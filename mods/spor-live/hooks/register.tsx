import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Capture, Check, Shadow } from '../types'
import type { Need } from '../types'
import type { Parsed } from './capture.mjs'
import type { DedupeItem } from './writer.mjs'
import {
  amendArgv,
  buildDedupePrompt,
  nearCandidates,
  parseDedupe,
  nodeIdFor,
  projectFrom,
  putArgv,
  renderNode,
  retractArgv,
} from './writer.mjs'
import { clock, compact, KIND_LOOK, MARK, summarize } from './view.mjs'
import {
  apply,
  buildPrompt,
  buildPrunePrompt,
  buildSurfacePrompt,
  live,
  parse,
  parseSearch,
  parseSurface,
  fitBundle,
  POINTER_BUDGET_CHARS,
  STEP_EVERY,
} from './capture.mjs'

export { apply, buildPrompt, buildPrunePrompt, parse } from './capture.mjs'

// spor-live WRITES. It forks the session (the main model over the
// cached transcript), asks what belongs in the graph, and writes each capture
// as a typed node tagged `captured_by: spor-live` for review; later
// checks amend or retract what earlier ones wrote. SPOR_LIVE_WRITE=0 keeps
// captures in shadow (state, pane, journal only). Surfacing is unchanged: a
// one-line pointer to a graph entry (SPOR_LIVE_SURFACE=0 turns it off).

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
let isWriting = true
let project: string | undefined
let isBandShown = true

async function openPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: 'Spor live' })
}

async function sporBin($: EngineInterface): Promise<string> {
  return (await $.env.get('SPOR_LIVE_SPOR_BIN').catch(() => undefined)) ?? 'spor'
}

async function spor(
  $: EngineInterface,
  args: readonly string[],
  stdin?: string,
): Promise<{ isOk: boolean; out: string }> {
  try {
    const ran = await $.process.run([await sporBin($), ...args], {
      timeoutMs: 20000,
      ...(stdin === undefined ? {} : { stdin }),
    })
    return { isOk: ran.exitCode === 0, out: `${ran.stdout}\n${ran.stderr}`.trim() }
  } catch (error) {
    return { isOk: false, out: String(error) }
  }
}

// Searches the graph for each new capture and asks one fork whether any
// same-type entry already records it. Returns capture number -> existing id.
// Fails open: on any error the captures are written as before.
async function matchExisting($: EngineInterface, fresh: readonly Capture[]): Promise<Map<number, string>> {
  try {
    const items: DedupeItem[] = []
    for (const one of fresh) {
      const found = await spor($, ['search', one.text])
      const candidates = found.isOk ? nearCandidates(one.kind, one.text, parseSearch(found.out)) : []
      if (candidates.length > 0) items.push({ n: one.n, kind: one.kind, text: one.text, candidates })
    }
    if (items.length === 0) return new Map()
    const reply = await $.model.fork({ prompt: buildDedupePrompt(items) })

    return reply.isAnswered ? parseDedupe(reply.text, items) : new Map()
  } catch {
    return new Map()
  }
}

// Writes what this check changed. Each step fails alone: a failed write is
// recorded on the capture and shown in the pane, and never stops the check.
async function persist($: EngineInterface, parsed: Parsed, noted: number): Promise<void> {
  const value = await read($, shadow)
  const session = await $.session.id().catch(() => 'unknown')
  const results = new Map<number, Partial<Capture>>()
  const fresh = value.captures.filter(
    one => one.at === noted && one.nodeId === undefined && one.matchedId === undefined && one.retracted === undefined,
  )
  const matched = await matchExisting($, fresh)
  for (const [n, matchedId] of matched) results.set(n, { matchedId })

  for (const one of fresh) {
    if (matched.has(one.n)) continue
    const id = nodeIdFor(one.kind, one.text)
    const write = (nodeId: string) =>
      spor($, putArgv, renderNode(one, { id: nodeId, project, session }))
    let written = await write(id)
    let nodeId = id
    if (!written.isOk) {
      // Usually an id collision with an older node: one retry on a session suffix.
      nodeId = `${id}-${session.replace(/[^a-z0-9]/gi, '').slice(0, 6).toLowerCase()}`
      written = await write(nodeId)
    }
    results.set(
      one.n,
      written.isOk ? { nodeId } : { writeError: written.out.split('\n')[0]?.slice(0, 200) },
    )
  }

  for (const amend of parsed.amends) {
    const hit = value.captures.find(one => one.n === amend.n)
    if (hit?.nodeId === undefined) continue
    for (const args of amendArgv(hit.nodeId, hit.text)) await spor($, args)
  }

  for (const retract of parsed.retracts) {
    const hit = value.captures.find(one => one.n === retract.n)
    if (hit?.nodeId === undefined) continue
    for (const args of retractArgv(hit.nodeId, hit.kind, hit.retracted ?? retract.why))
      await spor($, args)
  }

  if (results.size === 0) return
  await update($, shadow, now => ({
    ...now,
    captures: now.captures.map(one =>
      results.has(one.n) ? { ...one, ...results.get(one.n) } : one,
    ),
  }))
}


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
      `${home}/.spor/journal/live/${sid}.jsonl`,
      `${lines.join('\n')}\n`,
    )
  } catch {
    // The journal is a convenience for evaluation; the pane still has it all.
  }
}

// Needs asked in the current context window. A compaction starts a new one.
const inWindow = (value: Shadow) =>
  (value.needs ?? []).filter(one => (one.window ?? 0) === (value.window ?? 0))

// Surfacing: run the lookup the fork asked for, let a second fork pick every
// result worth an interruption, and hand the agent one bundled message. Fails
// closed: any error, and nothing is shown.
async function surface($: EngineInterface, need: Need): Promise<Need> {
  try {
    const before = await read($, shadow)
    const window = before.window ?? 0
    const mine = inWindow(before)
    const told = mine.flatMap(one => one.shown ?? [])
    const room = POINTER_BUDGET_CHARS - mine.reduce((sum, one) => sum + (one.chars ?? 0), 0)
    if (room <= 0) return { ...need, window, failed: 'budget' }

    const ran = await $.process.run([await sporBin($), 'search', need.query], { timeoutMs: 20000 })
    if (ran.exitCode !== 0) return { ...need, window, failed: `search exit ${ran.exitCode}` }
    const candidates = parseSearch(ran.stdout).filter(one => !told.includes(one.id))
    if (candidates.length === 0) return { ...need, window, found: 0, shown: [] }

    const reply = await $.model.fork({
      prompt: buildSurfacePrompt(need.query, candidates),
    })
    if (!reply.isAnswered)
      return { ...need, window, found: candidates.length, failed: reply.reason }
    const picked = parseSurface(reply.text, candidates).flatMap(one => {
      const entry = candidates.find(c => c.id === one.id)
      return entry === undefined ? [] : [{ id: entry.id, title: entry.title, why: one.why }]
    })
    const fit = fitBundle(need.query, picked, room)
    if (fit.entries.length > 0)
      await $.session.append({
        message: { type: 'user', content: [{ type: 'text', text: fit.text }] },
      })

    return {
      ...need,
      window,
      found: candidates.length,
      shown: fit.entries.map(one => one.id),
      chars: fit.text.length,
      ...(fit.entries.length < picked.length ? { failed: 'budget' } : {}),
    }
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
            inWindow(before).map(one => one.query),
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
          : parsed.needs.map(query => ({ query, trigger, at, window: value.window ?? 0 }))

        return {
          ...value,
          captures: next.captures,
          needs: [...(value.needs ?? []), ...needs].slice(-50),
        }
      })
      if (counts.added + counts.amended + counts.retracted > 0)
        outcome = 'captured'
      else if (!isEmpty) outcome = 'deduped'
      if (isWriting && !isEmpty) await persist($, parsed, at)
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
        if (done.failed === 'budget')
          $.ui.toast('spor-live: pointer budget for this context window is spent')
      }
    }

    const after = await read($, shadow)
    $.ui.status(`spor-live ${live(after.captures).length}`)
    if (counts.added > 0) {
      const ids = after.captures.filter(one => one.at === noted && one.nodeId).map(one => one.nodeId)
      $.ui.toast(
        isWriting
          ? `spor-live: wrote ${ids.length} of ${counts.added} capture(s) ${ids.join(', ')}`
          : `spor-live (shadow): ${counts.added} would-be capture(s)`,
      )
    }
    await journal($, after)

    return outcome
  } catch {
    return 'error'
  } finally {
    isFlying = false
  }
}

export const register: Register = (on, options) => {
  isBandShown = options.showBand !== false

  on('session.start', async ($, e, next) => {
    // The SessionEnd distiller's headless session must not be observed.
    isOff = (await $.env.get('SPOR_DISTILLING').catch(() => undefined)) !== undefined
    isSurfacing = (await $.env.get('SPOR_LIVE_SURFACE').catch(() => undefined)) !== '0'
    isWriting = (await $.env.get('SPOR_LIVE_WRITE').catch(() => undefined)) !== '0'
    if (isWriting && !isOff) project = projectFrom((await spor($, ['status', '--quiet'])).out)
    await $.command.register({
      name: 'spor-live',
      description:
        'Spor live captures for this session: open the history pane, "check" to look now, or "prune" for the closing review',
    })

    return next(e)
  })

  on('command.run', { command: 'spor-live' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'check' || arg === 'prune') {
      const outcome = await check($, arg === 'prune' ? 'prune' : 'manual')

      return { text: `spor-live ${arg}: ${outcome}` }
    }
    await openPane($)

    return {
      text: isWriting
        ? 'Spor live pane opened. Captures are written to the graph, tagged captured_by: spor-live.'
        : 'Spor live pane opened. Nothing here is written to the graph.',
    }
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

    const result = await next(e)
    // What the agent was shown may be gone from the summary: a new window
    // gets a fresh pointer budget and may be shown the same entries again.
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result))
      await update($, shadow, value => ({ ...value, window: (value.window ?? 0) + 1 }))

    return result
    // An observer must never cost the session its compaction.
  }).catch(($, e, next) => next(e))

  // The always-visible overview: one row above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!isBandShown || isOff || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const sum = summarize(await read($, shadow))
    const latest = sum.latest === undefined ? undefined : KIND_LOOK[sum.latest.kind]

    return (
      <Box flexDirection="row" gap={1} width={e.props.bodyColumns}>
        <Text wrap="end">
          <Text color="claude" weight="semibold">{`${MARK} spor live`}</Text>
          {sum.checks === 0 && sum.latest === undefined && sum.retracted === 0 ? (
            <Text dimColor> · watching this session</Text>
          ) : (
            <Text>
              {isWriting ? (
                <Text color="success">{`  ✎ ${sum.written} written`}</Text>
              ) : (
                <Text dimColor>{`  ◌ ${sum.unwritten} in shadow`}</Text>
              )}
              {sum.failed > 0 && <Text color="error">{`  ✗ ${sum.failed} failed`}</Text>}
              {sum.known > 0 && <Text dimColor>{`  = ${sum.known} known`}</Text>}
              <Text color="claude">{`  ↪ ${sum.pointers} pointers`}</Text>
              {latest !== undefined && sum.latest !== undefined && (
                <Text>
                  <Text dimColor>{'  · '}</Text>
                  <Text color={latest.color}>{`${latest.glyph} `}</Text>
                  <Text dimColor>{sum.latest.text}</Text>
                </Text>
              )}
            </Text>
          )}
        </Text>
        <Button key="history" label="history" plain onPress={() => openPane($)} />
      </Box>
    )
  })

  // The full history: every capture and where it went, then the pointers.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const value = await read($, shadow)
    const sum = summarize(value)
    const last = value.checks[value.checks.length - 1]
    const captures = [...value.captures].reverse()
    const needs = [...(value.needs ?? [])].reverse().filter(one => one.found !== undefined || one.failed)

    return (
      <Box flexDirection="column" gap={1} width={e.props.bodyColumns}>
        <Box flexDirection="column">
          <Text>
            <Text color="claude" weight="semibold">{`${MARK} spor live `}</Text>
            <Text dimColor>{isWriting ? '· writing to the graph, tagged for review' : '· shadow mode: nothing is written'}</Text>
          </Text>
          <Text>
            <Text color="success">{`✎ ${sum.written} written`}</Text>
            <Text color={sum.failed > 0 ? 'error' : 'subtle'}>{`   ✗ ${sum.failed} failed`}</Text>
            <Text dimColor>{`   = ${sum.known} already known`}</Text>
            <Text dimColor>{`   ⊘ ${sum.retracted} retracted`}</Text>
            <Text color="claude">{`   ↪ ${sum.pointers} pointers from ${sum.lookups} lookups`}</Text>
          </Text>
        </Box>

        <Box flexDirection="column">
          <Text weight="semibold">Captures</Text>
          {captures.length === 0 && <Text dimColor>Nothing captured yet.</Text>}
          {captures.map(one => {
            const look = KIND_LOOK[one.kind]
            const isGone = one.retracted !== undefined

            return (
              <Box key={`capture-${one.n}`} flexDirection="column">
                <Text dimColor={isGone} strikethrough={isGone}>
                  <Text color={isGone ? 'subtle' : look.color} mono>{`${look.glyph} ${look.label.padEnd(9)}`}</Text>
                  {one.text}
                </Text>
                {isGone ? (
                  <Text dimColor>{`  ⊘ retracted: ${one.retracted}`}</Text>
                ) : one.matchedId !== undefined ? (
                  <Text dimColor>{`  = already in graph: ${one.matchedId} · ${one.trigger} · ${clock(one.at)}`}</Text>
                ) : one.writeError !== undefined ? (
                  <Text color="error">{`  ✗ write failed: ${one.writeError}`}</Text>
                ) : (
                  <Text dimColor>
                    {`  ${one.nodeId === undefined ? '◌ not written' : `→ ${one.nodeId}`} · ${one.trigger} · ${clock(one.at)}${one.amended > 0 ? ' · amended' : ''}${one.answers === undefined ? '' : ` · answers ${one.answers}`}`}
                  </Text>
                )}
              </Box>
            )
          })}
        </Box>

        <Box flexDirection="column">
          <Text weight="semibold">Pointers</Text>
          {needs.length === 0 && <Text dimColor>No lookups yet.</Text>}
          {needs.map(one => (
            <Box key={`need-${one.at}-${one.query}`} flexDirection="column">
              <Text>
                <Text color="claude">↪ </Text>
                {one.query}
              </Text>
              <Text dimColor={one.failed !== 'budget'} color={one.failed === 'budget' ? 'warning' : undefined}>
                {`  ${(one.shown ?? []).length > 0 ? (one.shown ?? []).join(', ') : 'nothing shown'} · ${one.found ?? 0} found${one.failed === undefined ? '' : ` · ${one.failed}`} · ${clock(one.at)}`}
              </Text>
            </Box>
          ))}
        </Box>

        <Text dimColor>
          {`${sum.checks} ${sum.checks === 1 ? 'check' : 'checks'} · last: ${last?.outcome ?? 'none yet'} (${last?.trigger ?? '-'}) · ${compact(sum.outputTokens)} out / ${compact(sum.uncachedTokens)} uncached tokens`}
        </Text>
      </Box>
    )
  })
}
