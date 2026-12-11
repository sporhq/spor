import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import type { Capture, Shadow } from '../types'
import { KIND_LOOK, summarize } from './view.mjs'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const at = Date.UTC(2026, 11, 9, 14, 3)
const capture = (n: number, more: Partial<Capture>): Capture => ({
  n,
  kind: 'decision',
  text: `Capture ${n}.`,
  trigger: 'turn-end',
  at,
  amended: 0,
  ...more,
})

test('the summary counts writes, failures, retractions and pointers', () => {
  const value: Shadow = {
    captures: [
      capture(1, { nodeId: 'dec-a' }),
      capture(2, { kind: 'answer', nodeId: 'dec-b' }),
      capture(3, { writeError: 'invalid node' }),
      capture(4, { nodeId: 'dec-c', retracted: 'reversed' }),
    ],
    checks: [],
    needs: [{ query: 'q', trigger: 'step', at, shown: ['dec-x', 'question-y'] }],
  }
  const sum = summarize(value)
  expect(sum.written).toBe(2)
  expect(sum.failed).toBe(1)
  expect(sum.retracted).toBe(1)
  expect(sum.pointers).toBe(2)
  expect(sum.latest?.n).toBe(3)
})

test('every kind has a glyph, a label and a theme colour', () => {
  for (const kind of ['decision', 'answer', 'dead-end', 'deferred', 'question'] as const) {
    expect(KIND_LOOK[kind].glyph.length > 0).toBe(true)
    expect(KIND_LOOK[kind].color.length > 0).toBe(true)
  }
})

const BAND = {
  plugin: 'spor-live',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 6 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'spor-live',
  component: 'Pane',
  requestId: 'spor-live',
  props: {
    title: 'Spor live',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

function engine(on: On, opened: string[]) {
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('env.get', () => ({ value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('process.run', (_, e) => ({
    value: {
      exitCode: e.argv[1] === 'put-node' && e.init?.stdin?.includes('Breaks') ? 1 : 0,
      stdout: e.argv[1] === 'status' ? 'repo:     work\n' : '',
      stderr: e.argv[1] === 'put-node' && e.init?.stdin?.includes('Breaks') ? 'invalid node: bad edge' : '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('model.fork', () => ({
    value: {
      isAnswered: true,
      text: 'capture: answer | Carl said Wecab is an Agreement.\ncapture: deferred | Breaks the writer on purpose.',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }))
}

async function oneCheck($: Engine) {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({
    command: 'spor-live',
    args: 'check',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
}

test('the band sums up the session and opens the history, on terminal and desktop', async ($, on) => {
  const opened: string[] = []
  engine(on, opened)
  await oneCheck($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /1 written/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /1 failed/ })) !== undefined).toBe(true)
    await ui.press({ key: 'history' })
    await ui.unmount()
  }
  expect(opened.filter(id => id === 'spor-live').length).toBe(2)
})

test('the band stays out of the way of a survey', async ($, on) => {
  engine(on, [])
  await oneCheck($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, hasSurvey: true } })
  expect(await ui.find({ type: 'Text', text: /written/ })).toBeUndefined()
  await ui.unmount()
})

test('showBand: false turns the band off', { options: { showBand: false } }, async ($, on) => {
  engine(on, [])
  await oneCheck($)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /written/ })).toBeUndefined()
  await ui.unmount()
})

test('the history pane shows each capture, its node and a failed write', async ($, on) => {
  engine(on, [])
  await oneCheck($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Carl said Wecab is an Agreement/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /→ dec-carl-said-wecab-is-an-agreement/ })) !== undefined).toBe(true)
    expect((await ui.find({ type: 'Text', text: /write failed: invalid node: bad edge/ })) !== undefined).toBe(true)
    await ui.unmount()
  }
})
