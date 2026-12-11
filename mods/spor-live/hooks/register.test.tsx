import { expect, test } from 'claude-code/testing'

import { apply, buildPrunePrompt, parse } from './register'
import { bundleText, buildPrompt, parseSearch, parseSurface } from './capture.mjs'

test('parse reads captures, amends, retracts and none', () => {
  expect(parse('capture: none').isNone).toBe(true)

  const parsed = parse(
    [
      'capture: dead-end | Tailing the transcript file from a command hook lost rows under compaction.',
      'capture: trivia | not a kind',
      'amend: 1 | Use model.fork, not a small model, for the capture judge.',
      'retract: 2 | reversed later',
      'some chatter',
    ].join('\n'),
  )

  expect(parsed.adds.length).toBe(1)
  expect(parsed.adds[0]?.kind).toBe('dead-end')
  expect(parsed.amends[0]?.n).toBe(1)
  expect(parsed.retracts[0]?.why).toBe('reversed later')
})

test('apply dedupes, amends and retracts without renumbering', () => {
  const first = apply(
    [],
    parse('capture: decision | Captures only, never typed nodes.\ncapture: deferred | Rerank with a small model.'),
    'manual',
    1,
  )
  expect(first.added).toBe(2)

  const second = apply(
    first.captures,
    parse('capture: decision | captures only, never typed nodes\namend: 2 | Rerank recall with a small model later.\nretract: 1 | changed mind'),
    'manual',
    2,
  )

  expect(second.added).toBe(0)
  expect(second.amended).toBe(1)
  expect(second.retracted).toBe(1)
  expect(second.captures.map(one => one.n)).toEqual([1, 2])
  expect(second.captures[0]?.retracted).toBe('changed mind')
})

test('the closing review lists live captures and can only amend or retract', () => {
  const noted = apply(
    [],
    parse('capture: dead-end | Polling the worker log does not show a stuck run.\ncapture: deferred | Roll the fix to production.'),
    'manual',
    1,
  ).captures
  const withRetract = apply(noted, parse('retract: 2 | rolled later'), 'manual', 2).captures
  const prompt = buildPrunePrompt(withRetract)

  expect(prompt.includes('1. [dead-end] Polling the worker log')).toBe(true)
  expect(prompt.includes('Roll the fix')).toBe(false)

  const reply = parse('amend: 1 | A stuck run does not show in the worker log.\ncapture: decision | a new one')
  const pruned = apply(withRetract, { ...reply, adds: [] }, 'prune', 3)
  expect(pruned.added).toBe(0)
  expect(pruned.amended).toBe(1)
  expect(pruned.captures.length).toBe(2)
})

test('a need line is read beside the captures, and a shown entry must be a candidate', () => {
  const parsed = parse('capture: none\nneed: spor digest hook noise on short prompts\nneed: a second one')
  expect(parsed.isNone).toBe(true)
  expect(parsed.needs).toEqual(['spor digest hook noise on short prompts'])
  expect(buildPrompt([], parsed.needs).includes('do not ask again')).toBe(true)

  const candidates = [{ id: 'dec-a', title: 'A', summary: 'a' }]
  expect(parseSurface('show: none', candidates)).toEqual([])
  expect(
    parseSurface('show: dec-a | use the async gate\nshow: dec-made-up | x', candidates),
  ).toEqual([{ id: 'dec-a', why: 'use the async gate' }])
})

test('a lookup the fork asks for ends as a pointer message to the agent', async ($, on) => {
  const notes: string[] = []
  let forks = 0
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout:
        '- **issue-a — Expired bearer reads as a 404** (issue, spor, 2026-10-01): The router mislabels it.\n- **find-b — Gardener: cold** (finding, spor, 2026-10-02): noise',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('session.append', (_, e, next) => {
    const block = e.message.content[0]
    if (block?.type === 'text' && typeof block.text === 'string')
      notes.push(block.text)

    return next(e)
  })
  on('model.fork', () => {
    forks += 1

    return {
      value: {
        isAnswered: true,
        text:
          forks === 1
            ? 'capture: none\nneed: spor search 404 from the hosted server'
            : 'show: issue-a | re-authenticate before debugging the route',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.command.run({
    command: 'spor-live',
    args: 'check',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

  expect(forks).toBe(2)
  expect(notes.length).toBe(1)
  expect(notes[0]?.includes('- issue-a (Expired bearer reads as a 404): re-authenticate before debugging the route')).toBe(true)
  expect(parseSearch('- **find-b — x** (finding): y')).toEqual([])
  expect(bundleText('q', [{ id: 'x', title: 'a b c d e f g h i j k l m n', why: 'w' }]).includes('a b c d e f g h i j k l…')).toBe(true)
})

test('a manual check stores the fork\'s captures and the pane lists them', async ($, on) => {
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', () => ({ value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('model.fork', () => ({
    value: {
      isAnswered: true,
      text: 'capture: decision | Sidecar output lands as captures only.',
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 0,
      },
    },
  }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({
    command: 'spor-live',
    args: 'check',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })
  expect(ran.text).toBe('spor-live check: captured')

  const ui = await $.ui.mount({
    plugin: 'spor-live',
    component: 'Pane',
    requestId: 'spor-live',
    surface: 'terminal',
    props: {
      title: 'Spor live (shadow)',
      isFocused: false,
      bodyColumns: 80,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  })
  const row = await ui.find({ type: 'Text', text: /captures only/ })
  expect(row?.text.includes('◆ decision')).toBe(true)
  expect(row?.text.endsWith('Sidecar output lands as captures only.')).toBe(true)
  await ui.unmount()
})

test('the prompt asks for a lookup on a system the agent takes as precedent', () => {
  const prompt = buildPrompt([])
  expect(prompt.includes('precedent or source of truth')).toBe(true)
  expect(prompt.includes('look up that system by name')).toBe(true)
})

test('the prompt captures a user correction as a standing fact of its own', () => {
  const prompt = buildPrompt([])
  expect(prompt.includes('corrects an assumption')).toBe(true)
  expect(prompt.includes('separate from any capture that applies it')).toBe(true)
})
