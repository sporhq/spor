import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { buildDedupePrompt, nearCandidates, parseDedupe } from './writer.mjs'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const existing = {
  id: 'dec-spor-live-limits-graph-pointers-to',
  title: 'spor-live limits graph pointers',
  summary:
    'spor-live limits graph pointers to the agent by relevance and a 6,000-character budget per context window, not a count, because Spor nodes are atomic; the budget resets at each compaction.',
}
const otherType = { ...existing, id: 'task-spor-live-pointer-budget' }
const unrelated = {
  id: 'dec-snow-cli-output-in-csv',
  title: 'snow CLI output stops',
  summary: 'snow CLI output in csv or json stops after the first row when a DATE column is NULL.',
}
const text =
  'spor-live limits pointers to the agent by relevance plus a 6,000-character budget per context window that resets at each compaction, instead of a count.'

test('only same-type entries that share enough words are candidates', () => {
  const near = nearCandidates('decision', text, [existing, otherType, unrelated])
  expect(near.map(one => one.id)).toEqual([existing.id])
  expect(nearCandidates('deferred', text, [existing]).length).toBe(0)
})

test('the dedupe reply names a listed entry or none', () => {
  const items = [
    { n: 1, kind: 'decision' as const, text, candidates: [existing] },
    { n: 2, kind: 'decision' as const, text: 'Another fact.', candidates: [existing] },
  ]
  expect(buildDedupePrompt(items).includes(existing.id)).toBe(true)
  const same = parseDedupe(`same: 1 | ${existing.id}\nnew: 2\nsame: 2 | dec-made-up`, items)
  expect([...same.entries()]).toEqual([[1, existing.id]])
})

function harness(on: On, dedupeReply: string, writes: string[]) {
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('env.get', () => ({ value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    if (e.argv[1] === 'put-node') writes.push(e.init?.stdin ?? '')
    const stdout =
      e.argv[1] === 'search'
        ? `- **${existing.id} — ${existing.title}** (decision, work, 2026-12-09): ${existing.summary}`
        : e.argv[1] === 'status'
          ? 'repo:     work\n'
          : ''

    return {
      value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('model.fork', (_, e) => ({
    value: {
      isAnswered: true,
      text: e.prompt.includes('already records the same fact') ? dedupeReply : `capture: decision | ${text}`,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }))
}

const check = async ($: Engine) => {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({
    command: 'spor-live',
    args: 'check',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
}

const PANE = {
  plugin: 'spor-live',
  component: 'Pane',
  requestId: 'spor-live',
  surface: 'terminal',
  props: {
    title: 'Spor live',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

test('a capture the graph already holds is linked, not written again', async ($, on) => {
  const writes: string[] = []
  harness(on, `same: 1 | ${existing.id}`, writes)
  await check($)

  expect(writes.length).toBe(0)
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: new RegExp(`already in graph: ${existing.id}`) })) !== undefined).toBe(true)
  await ui.unmount()
})

test('a capture the fork judges new is written', async ($, on) => {
  const writes: string[] = []
  harness(on, 'new: 1', writes)
  await check($)

  expect(writes.length).toBe(1)
})
