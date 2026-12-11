// The pure half of the graph writes: how a capture becomes a Spor node,
// and the spor argv lists that write, amend and retract it. No engine calls.
import type { Capture, CaptureKind } from '../types'
import type { Candidate } from './capture.mjs'

export const CAPTURED_BY = 'spor-live'

type Shape = { type: 'decision' | 'task' | 'question'; prefix: string; status: string; closed?: string }

// Every kind names its type and status explicitly: `spor add` defaults to task,
// which is how decisions ended up filed as task- nodes.
const SHAPES: Record<CaptureKind, Shape> = {
  decision: { type: 'decision', prefix: 'dec-', status: 'active', closed: 'rejected' },
  answer: { type: 'decision', prefix: 'dec-', status: 'active', closed: 'rejected' },
  'dead-end': { type: 'decision', prefix: 'dec-', status: 'rejected', closed: 'rejected' },
  deferred: { type: 'task', prefix: 'task-', status: 'open', closed: 'abandoned' },
  // A question has no status that means "never asked"; the marker alone retracts it.
  question: { type: 'question', prefix: 'question-', status: 'open' },
}

export const shapeOf = (kind: CaptureKind): Shape => SHAPES[kind]

const SLUG_WORDS = 7

export function nodeIdFor(kind: CaptureKind, text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, SLUG_WORDS)
    .join('-')

  return `${SHAPES[kind].prefix}${slug || 'capture'}`
}

// JSON strings are valid YAML double-quoted scalars.
const scalar = (text: string) => JSON.stringify(text)

const TITLE_CHARS = 120

function titleOf(text: string): string {
  const first = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text
  return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS - 1)}…` : first
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10)

export function renderNode(
  capture: Pick<Capture, 'kind' | 'text' | 'at' | 'trigger'> & { answers?: string },
  where: { id: string; project?: string; session: string },
): string {
  const shape = SHAPES[capture.kind]
  const lines = [
    '---',
    `id: ${where.id}`,
    `type: ${shape.type}`,
    `status: ${shape.status}`,
    ...(where.project ? [`project: ${where.project}`] : []),
    `title: ${scalar(titleOf(capture.text))}`,
    `summary: ${scalar(capture.text)}`,
    `date: ${day(capture.at)}`,
    `captured_by: ${CAPTURED_BY}`,
    `captured_session: ${where.session}`,
    `captured_trigger: ${capture.trigger}`,
    `captured_kind: ${capture.kind}`,
    ...(capture.answers ? ['edges:', `  - {type: answers, to: ${capture.answers}}`] : []),
    '---',
    '',
    // The text lives in `summary` only, so a later amend (a frontmatter patch)
    // cannot leave a stale copy in the body.
    `Written by ${CAPTURED_BY} from session ${where.session} (${capture.trigger}). The capture is the summary above. Accept it with \`spor patch ${where.id} --unset captured_by\`.`,
    '',
  ]

  return lines.join('\n')
}

export const putArgv = ['put-node', '-', '--if-exists', 'error'] as const

export function amendArgv(id: string, text: string): string[][] {
  return [['patch', id, `summary=${text}`, `title=${titleOf(text)}`]]
}

export function retractArgv(id: string, kind: CaptureKind, why: string): string[][] {
  const steps = [['patch', id, `retracted_why=${why || 'retracted'}`]]
  const closed = SHAPES[kind].closed
  if (closed !== undefined && closed !== SHAPES[kind].status)
    steps.push(['set-status', id, closed])

  return steps
}

// `spor status --quiet` prints `repo:     <slug>`; that slug is the project.
export function projectFrom(stdout: string): string | undefined {
  return /^repo:\s+(\S+)\s*$/m.exec(stdout)?.[1]
}

// --- Match before write -------------------------------------------------
// Sessions run apart, so one fact reached the graph several times in other
// words. Before a write, the graph is searched for the capture's text; entries
// of the same type that share enough words go to one fork, which judges
// whether any already records the same fact. Words alone cannot: real
// duplicates and related-but-different facts overlap about as much.

const STOP = new Set(
  'the a an and or of to in on for is are was be by with as at it its that this from not no but so if then than into only when which who what can cannot does do has have had their there these those also any each per one via use used'.split(
    ' ',
  ),
)

function words(text: string): Set<string> {
  const found = text.toLowerCase().match(/[a-z0-9][a-z0-9_.\-/]*[a-z0-9]/g) ?? []

  return new Set(found.filter(one => one.length > 2 && !STOP.has(one)))
}

// Shared words over the smaller set: 1 when one text holds the other's words.
function overlap(a: string, b: string): number {
  const left = words(a)
  const right = words(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const one of left) if (right.has(one)) shared += 1

  return shared / Math.min(left.size, right.size)
}

// Low on purpose: this only keeps noise away from the fork, which decides.
const MIN_OVERLAP = 0.3
const MAX_CANDIDATES = 5

export function nearCandidates(
  kind: CaptureKind,
  text: string,
  candidates: readonly Candidate[],
): Candidate[] {
  const prefix = SHAPES[kind].prefix

  return candidates
    .filter(one => one.id.startsWith(prefix))
    .map(one => ({ one, score: overlap(text, `${one.title} ${one.summary}`) }))
    .filter(hit => hit.score >= MIN_OVERLAP)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map(hit => hit.one)
}

export type DedupeItem = { n: number; kind: CaptureKind; text: string; candidates: readonly Candidate[] }

export function buildDedupePrompt(items: readonly DedupeItem[]): string {
  return [
    'You are a silent observer of this session, not a participant. You have no tools. Answer straight away in the exact line format below and nothing else.',
    '',
    'Each numbered capture below is about to be written to the team knowledge graph. Under it are graph entries that may already record it. For each capture, decide whether one entry already records the same fact: the same claim or decision, even in other words or with less detail. An entry on the same topic that states a different fact, a different finding or a later change is NOT the same.',
    '',
    ...items.flatMap(item => [
      `${item.n}. ${item.text}`,
      ...item.candidates.map(one => `   - ${one.id}: ${one.summary}`),
    ]),
    '',
    'Output one line per capture:',
    'same: <capture number> | <entry id>',
    'new: <capture number>',
  ].join('\n')
}

export function parseDedupe(reply: string, items: readonly DedupeItem[]): Map<number, string> {
  const out = new Map<number, string>()

  for (const raw of reply.split('\n')) {
    const hit = /^\s*same:\s*(\d+)\s*\|\s*(\S+)\s*$/i.exec(raw)
    if (hit === null) continue
    const n = Number(hit[1])
    const id = (hit[2] ?? '').replace(/[`*]/g, '')
    const item = items.find(one => one.n === n)
    if (item?.candidates.some(one => one.id === id) && !out.has(n)) out.set(n, id)
  }

  return out
}
