import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

import { parse } from './capture.mjs'
import { nodeIdFor, renderNode, retractArgv } from './writer.mjs'

const base = {
  n: 1,
  trigger: 'turn-end',
  at: Date.UTC(2026, 11, 9, 12),
  amended: 0,
}

test('an answer relayed from a person names its question and becomes a decision', () => {
  const parsed = parse(
    'capture: answer | Carl Strömbeck said on 2026-12-09 that Wecab members pay their own invoices, so Wecab is an Agreement. | answers question-ou-wecab-group-or-agreement',
  )
  expect(parsed.adds).toEqual([
    {
      kind: 'answer',
      text: 'Carl Strömbeck said on 2026-12-09 that Wecab members pay their own invoices, so Wecab is an Agreement.',
      answers: 'question-ou-wecab-group-or-agreement',
    },
  ])

  const node = renderNode(
    { ...base, ...parsed.adds[0]!, kind: 'answer' },
    { id: 'dec-x', project: 'work', session: 's1' },
  )
  expect(node.includes('type: decision\n')).toBe(true)
  expect(node.includes('status: active\n')).toBe(true)
  expect(node.includes('project: work\n')).toBe(true)
  expect(node.includes('captured_by: spor-live\n')).toBe(true)
  expect(node.includes('captured_session: s1\n')).toBe(true)
  expect(node.includes('date: 2026-12-09\n')).toBe(true)
  expect(node.includes('{type: answers, to: question-ou-wecab-group-or-agreement}')).toBe(true)
})

test('each kind maps to an explicit type and status, never the task default', () => {
  const rendered = (kind: 'decision' | 'dead-end' | 'deferred' | 'question') =>
    renderNode({ ...base, kind, text: 'Some text.' }, { id: 'x', session: 's' })

  expect(rendered('decision').includes('type: decision\nstatus: active')).toBe(true)
  expect(rendered('dead-end').includes('type: decision\nstatus: rejected')).toBe(true)
  expect(rendered('deferred').includes('type: task\nstatus: open')).toBe(true)
  expect(rendered('question').includes('type: question\nstatus: open')).toBe(true)
  expect(rendered('decision').includes('project:')).toBe(false)
})

test('ids carry the type prefix and a slug of the first words', () => {
  expect(nodeIdFor('answer', 'Carl Strömbeck said Wecab members pay their own invoices.')).toBe(
    'dec-carl-strombeck-said-wecab-members-pay-their',
  )
  expect(nodeIdFor('deferred', 'Roll the fix to prod.').startsWith('task-roll-the-fix-to-prod')).toBe(true)
  expect(nodeIdFor('question', 'Who owns X?')).toBe('question-who-owns-x')
})

test('a title and summary with quotes and colons stay valid YAML', () => {
  const node = renderNode(
    { ...base, kind: 'decision', text: 'Use "B2B_Account": only that record type is a customer.' },
    { id: 'dec-y', session: 's' },
  )
  expect(node.includes('summary: "Use \\"B2B_Account\\": only that record type is a customer."')).toBe(true)
})

test('a retracted capture is marked and closed per type', () => {
  expect(retractArgv('dec-a', 'decision', 'reversed')).toEqual([
    ['patch', 'dec-a', 'retracted_why=reversed'],
    ['set-status', 'dec-a', 'rejected'],
  ])
  expect(retractArgv('task-a', 'deferred', 'done')[1]).toEqual(['set-status', 'task-a', 'abandoned'])
  expect(retractArgv('question-a', 'question', 'moot').length).toBe(1)
})

type Run = { argv: readonly string[]; stdin?: string }

function harness(
  on: On,
  replies: string[],
  env: Record<string, string> = {},
) {
  const runs: Run[] = []
  let forks = 0
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    runs.push({ argv: e.argv, stdin: e.init?.stdin })
    const isStatus = e.argv[1] === 'status'
    const isPut = e.argv[1] === 'put-node'

    return {
      value: {
        exitCode: 0,
        stdout: isStatus
          ? 'mode:     local\nrepo:     work\n'
          : isPut
            ? 'put-node created: dec-x @ abc\n'
            : '',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('model.fork', () => {
    const text = replies[Math.min(forks, replies.length - 1)] ?? 'capture: none'
    forks += 1

    return {
      value: {
        isAnswered: true,
        text,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })

  return runs
}

const check = ($: Engine, args = 'check') =>
  $.command.run({
    command: 'spor-live',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

test('a check writes each new capture to the graph through put-node on stdin', async ($, on) => {
  const runs = harness(on, [
    'capture: answer | Carl said Wecab members pay their own invoices. | answers question-wecab',
  ])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($)

  const put = runs.find(one => one.argv[1] === 'put-node')
  expect(put?.argv).toEqual(['spor', 'put-node', '-', '--if-exists', 'error'])
  expect(put?.stdin?.includes('type: decision')).toBe(true)
  expect(put?.stdin?.includes('project: work')).toBe(true)
  expect(put?.stdin?.includes('{type: answers, to: question-wecab}')).toBe(true)
})

test('a later retract closes the node the earlier check wrote', async ($, on) => {
  const runs = harness(on, [
    'capture: decision | Wecab is an Agreement, not a Group.',
    'retract: 1 | reversed by Carl later',
  ])
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($)
  await check($)

  const status = runs.find(one => one.argv[1] === 'set-status')
  expect(status?.argv[3]).toBe('rejected')
  expect(status?.argv[2]?.startsWith('dec-wecab-is-an-agreement')).toBe(true)
})

test('SPOR_LIVE_WRITE=0 keeps captures in shadow', async ($, on) => {
  const runs = harness(on, ['capture: decision | Wecab is an Agreement.'], {
    SPOR_LIVE_WRITE: '0',
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await check($)

  expect(ran.text).toBe('spor-live check: captured')
  expect(runs.some(one => one.argv[1] === 'put-node')).toBe(false)
})
