import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Check, Shadow } from '../types'
import type { Need } from '../types'
import {
  apply,
  buildPrompt,
  buildPrunePrompt,
  buildSurfacePrompt,
  live,
  MAX_POINTERS,
  parse,
  parseSearch,
  parseSurface,
  pointerText,
  STEP_EVERY,
} from './capture.mjs'

export { apply, buildPrompt, buildPrunePrompt, parse } from './capture.mjs'

// This mod never writes to the Spor graph. Captures are SHADOW ONLY. Surfacing
// is live: it may hand the agent a one-line pointer to a graph entry
// (SPOR_LIVE_SURFACE=0 turns that off). It forks the session
// (the main model over the cached transcript, as cc-plugin-you-should-know
// does), asks what a graph capture would be, and keeps the answers in session
// state, a pane, and a JSONL file for comparison against the SessionEnd
// distiller's output for the same session.

const PANE = 'spor-live'

const shadow = atom(
  { plugin: 'spor-live', key: 'shadow' } as const,
  { captures: [], checks: [] } as Shadow,
  { shape: 'shadow-1' },
)

// Module variables start over at a reload; state does not.
let isFlying = false
let isOff = false
let isSurfacing = true


async function journal($: EngineInterface, value: Shadow): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (home === undefined) return
    const sid = await $.session.id()
    const lines = [
      ...value.captures.map(one => JSON.stringify({ row: 'capture', ...one })),
      ...value.checks.map(one => JSON.stringify({ row: 'check', ...one })),
      ...(value.needs ?? []).map(one => JSON.stringify({ row: 'need', ...one })),
    ]
    await $.fs.write(
      `${home}/.spor/journal/live-shadow/${sid}.jsonl`,
      `${lines.join('\n')}\n`,
    )
  } catch {
    // The journal is a convenience for evaluation; the pane still has it all.
  }
}

// Surfacing: run the lookup the fork asked for, let a second fork decide
// whether any result is worth an interruption, and hand the agent a one-line
// pointer to it. Fails closed: any error, and nothing is shown.
async function surface($: EngineInterface, need: Need): Promise<Need> {
  try {
    const before = await read($, shadow)
    const told = (before.needs ?? []).flatMap(one => one.shown ?? [])
    if (told.length >= MAX_POINTERS) return { ...need, failed: 'cap' }

    const bin = (await $.env.get('SPOR_LIVE_SPOR_BIN').catch(() => undefined)) ?? 'spor'
    const ran = await $.process.run([bin, 'search', need.query], { timeoutMs: 20000 })
    if (ran.exitCode !== 0) return { ...need, failed: `search exit ${ran.exitCode}` }
    const candidates = parseSearch(ran.stdout).filter(one => !told.includes(one.id))
    if (candidates.length === 0) return { ...need, found: 0, shown: [] }

    const reply = await $.model.fork({
      prompt: buildSurfacePrompt(need.query, candidates),
    })
    if (!reply.isAnswered) return { ...need, found: candidates.length, failed: reply.reason }
    const picked = parseSurface(reply.text, candidates).slice(0, MAX_POINTERS - told.length)
    const shown: string[] = []
    for (const one of picked) {
      const entry = candidates.find(c => c.id === one.id)
      if (entry === undefined) continue
      await $.session.append({
        message: { type: 'user', content: [{ type: 'text', text: pointerText(entry) }] },
      })
      shown.push(entry.id)
    }

    return { ...need, found: candidates.length, shown }
  } catch {
    return { ...need, failed: 'error' }
  }
}

// trigger 'prune' is the closing review: same fork, same reply lines, but it
// may only amend and retract. `session.end` cannot run it (the whole end chain
// shares about 1.5 s and a fork takes several), so it is a command for now.
async function check($: EngineInterface, trigger: string): Promise<string> {
  if (isOff) return 'off'
  if (isFlying) return 'busy'
  isFlying = true

  try {
    const before = await read($, shadow)
    const isPrune = trigger === 'prune'
    if (isPrune && live(before.captures).length === 0) return 'nothing to prune'
    const started = Date.now()
    const reply = await $.model.fork({
      prompt: isPrune
        ? buildPrunePrompt(before.captures)
        : buildPrompt(
            before.captures,
            (before.needs ?? []).map(one => one.query),
          ),
    })
    const latencyMs = Date.now() - started
    const usage = 'usage' in reply ? reply.usage : undefined
    let outcome = reply.isAnswered ? 'none' : reply.reason
    let counts = { added: 0, amended: 0, retracted: 0 }
    let noted = -1

    if (reply.isAnswered) {
      const read_ = parse(reply.text)
      const parsed = isPrune ? { ...read_, adds: [] } : read_
      const isEmpty =
        parsed.adds.length + parsed.amends.length + parsed.retracts.length === 0
      if (isEmpty && !parsed.isNone) outcome = 'parse-failed'
      const at = Date.now()
      noted = at

      // Applied to the value as it stands now, not as it stood before the fork.
      await update($, shadow, value => {
        const next = apply(value.captures, parsed, trigger, at)
        counts = {
          added: next.added,
          amended: next.amended,
          retracted: next.retracted,
        }

        // The lookup is recorded here and run once the check's row is stored.
        const needs = isPrune
          ? []
          : parsed.needs.map(query => ({ query, trigger, at }))

        return {
          ...value,
          captures: next.captures,
          needs: [...(value.needs ?? []), ...needs].slice(-50),
        }
      })
      if (counts.added + counts.amended + counts.retracted > 0)
        outcome = 'captured'
      else if (!isEmpty) outcome = 'deduped'
    }

    const row: Check = {
      trigger,
      outcome,
      ...counts,
      latencyMs,
      outputTokens: usage?.output_tokens ?? 0,
      cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
      uncachedInputTokens:
        (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
      at: Date.now(),
    }
    await update($, shadow, value => ({
      ...value,
      checks: [...value.checks, row].slice(-200),
    }))

    // Not before a compaction (it would hold the compaction up) and not when
    // switched off. The capture fork has returned, so the two never overlap.
    if (isSurfacing && trigger !== 'pre-compact' && trigger !== 'prune') {
      const mine = (await read($, shadow)).needs?.filter(one => one.at === noted) ?? []
      for (const need of mine) {
        const done = await surface($, need)
        await update($, shadow, value => ({
          ...value,
          needs: (value.needs ?? []).map(one =>
            one.at === need.at && one.query === need.query ? done : one,
          ),
        }))
        if ((done.shown ?? []).length > 0)
          $.ui.toast(`spor-live: pointed the agent at ${(done.shown ?? []).join(', ')}`)
      }
    }

    const after = await read($, shadow)
    $.ui.status(`spor-live ${live(after.captures).length}`)
    if (counts.added > 0)
      $.ui.toast(`spor-live (shadow): ${counts.added} would-be capture(s)`)
    await journal($, after)

    return outcome
  } catch {
    return 'error'
  } finally {
    isFlying = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // The SessionEnd distiller's headless session must not be observed.
    isOff = (await $.env.get('SPOR_DISTILLING').catch(() => undefined)) !== undefined
    isSurfacing = (await $.env.get('SPOR_LIVE_SURFACE').catch(() => undefined)) !== '0'
    await $.command.register({
      name: 'spor-live',
      description:
        'Shadow Spor captures for this session: open the pane, "check" to look now, or "prune" for the closing review',
    })

    return next(e)
  })

  on('command.run', { command: 'spor-live' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'check' || arg === 'prune') {
      const outcome = await check($, arg === 'prune' ? 'prune' : 'manual')

      return { text: `spor-live ${arg}: ${outcome}` }
    }
    await $.ui.open({ id: PANE, title: 'Spor live (shadow)' })

    return { text: 'Spor live pane opened. Nothing here is written to the graph.' }
  })

  // Mid-turn: every few steps of a long main-thread turn, never a subagent's.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && e.index > 0 && e.index % STEP_EVERY === 0)
      void check($, 'step')

    return yield* next(e)
  })

  // A turn's end is a settle point.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && e.reason === 'answer')
      void check($, 'turn-end')

    return next(e)
  })

  // Compaction destroys the detail a capture needs: look first, and wait.
  on('session.compact', async ($, e, next) => {
    if (e.agentId === undefined && e.trigger !== 'precompute')
      await check($, 'pre-compact')

    return next(e)
    // An observer must never cost the session its compaction.
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const value = await read($, shadow)
    const last = value.checks[value.checks.length - 1]
    const output = value.checks.reduce((sum, one) => sum + one.outputTokens, 0)
    const uncached = value.checks.reduce(
      (sum, one) => sum + one.uncachedInputTokens,
      0,
    )
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)

    return (
      <Box flexDirection="column">
        <Text dimColor>
          shadow mode: nothing is written to the graph
        </Text>
        <Text dimColor>
          {`${(value.needs ?? []).length} lookups, ${(value.needs ?? []).flatMap(one => one.shown ?? []).length} pointers given; ${value.checks.length} checks, last: ${last?.outcome ?? 'none yet'} (${last?.trigger ?? '-'}); ${output} out / ${uncached} uncached in tokens`}
        </Text>
        {value.captures.length === 0 && (
          <Text dimColor>No would-be captures yet.</Text>
        )}
        {value.captures.slice(-room).map(one => (
          <Text dimColor={one.retracted !== undefined}>
            {`${one.n}. [${one.kind}${one.retracted !== undefined ? ', retracted' : one.amended > 0 ? ', amended' : ''}] ${one.text}`}
          </Text>
        ))}
      </Box>
    )
  })
}
