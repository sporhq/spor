import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { bundleText, fitBundle, parseSurface, POINTER_BUDGET_CHARS } from './capture.mjs'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const many = ['dec-a', 'dec-b', 'question-c', 'task-d'].map(id => ({
  id,
  title: `Title of ${id}`,
  summary: 's',
}))

test('every entry that clears the bar is kept: there is no count cap', () => {
  const reply = many.map(one => `show: ${one.id} | reason ${one.id}`).join('\n')
  expect(parseSurface(reply, many).map(one => one.id)).toEqual(['dec-a', 'dec-b', 'question-c', 'task-d'])
})

test('a lookup becomes one bundled message that lists every picked entry', () => {
  const text = bundleText('wecab classification', [
    { id: 'dec-a', title: 'Wecab is an Agreement', why: 'answers the open Wecab question' },
    { id: 'question-c', title: 'Who owns taxi nodes', why: 'still open; ask KAM' },
  ])
  expect(text.startsWith('Spor graph pointers for "wecab classification"')).toBe(true)
  expect(text.includes('- dec-a (Wecab is an Agreement): answers the open Wecab question')).toBe(true)
  expect(text.includes('- question-c (Who owns taxi nodes): still open; ask KAM')).toBe(true)
  expect(text.includes('spor get')).toBe(true)
})

test('the budget trims a bundle from the end, and an empty budget shows nothing', () => {
  const picked = many.map(one => ({ id: one.id, title: one.title, why: 'x'.repeat(100) }))
  const whole = fitBundle('q', picked, POINTER_BUDGET_CHARS)
  expect(whole.entries.length).toBe(4)

  const tight = fitBundle('q', picked, bundleText('q', picked.slice(0, 2)).length)
  expect(tight.entries.map(one => one.id)).toEqual(['dec-a', 'dec-b'])
  expect(tight.text.length <= bundleText('q', picked.slice(0, 2)).length).toBe(true)

  expect(fitBundle('q', picked, 10).entries).toEqual([])
})

const summary = { role: 'user' as const, text: 'Summary of the session so far.', toolUses: [] }

function harness(on: On, notes: string[]) {
  let forks = 0
  on('command.register', () => ({ value: { command: 'spor-live' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: e.name === 'SPOR_LIVE_WRITE' ? '0' : undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('process.run', () => ({
    value: {
      exitCode: 0,
      stdout: many.map(one => `- **${one.id} — ${one.title}** (decision, work, 2026-12-01): s`).join('\n'),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('session.append', (_, e, next) => {
    const block = e.message.content[0]
    if (block?.type === 'text' && typeof block.text === 'string') notes.push(block.text)

    return next(e)
  })
  on('session.compact', () => ({ messages: [summary] }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('model.fork', (_, e) => {
    forks += 1
    const isSurface = e.prompt.includes('The team knowledge graph was searched for')

    return {
      value: {
        isAnswered: true,
        text: isSurface
          ? many.map(one => `show: ${one.id} | matters`).join('\n')
          : `capture: none\nneed: wecab classification ${forks}`,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }
  })
}

const check = ($: Engine) =>
  $.command.run({
    command: 'spor-live',
    args: 'check',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  })

test('four related entries reach the agent as one message', async ($, on) => {
  const notes: string[] = []
  harness(on, notes)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($)

  expect(notes.length).toBe(1)
  for (const one of many) expect(notes[0]?.includes(`- ${one.id} `)).toBe(true)
})

test('an entry shown before a compaction can be shown again after it', async ($, on) => {
  const notes: string[] = []
  harness(on, notes)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await check($)
  await check($)
  expect(notes.length).toBe(1)

  await $.session.compact({ trigger: 'manual', messages: [summary] })
  await check($)
  expect(notes.length).toBe(2)
  expect(notes[1]?.includes('- dec-a ')).toBe(true)
})
