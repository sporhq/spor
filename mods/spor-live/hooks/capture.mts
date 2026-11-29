// The pure half of spor-live: the fork prompt, its reply parser, and how a
// reply changes the session's capture list. No engine calls, so the offline
// eval harness imports this same file.
import type { Capture, CaptureKind } from '../types'

export const STEP_EVERY = 6
const MAX_PER_CHECK = 3
const KINDS: readonly CaptureKind[] = [
  'decision',
  'dead-end',
  'deferred',
  'question',
]

export const live = (list: readonly Capture[]) =>
  list.filter(one => one.retracted === undefined)

const norm = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

export function buildPrompt(
  captures: readonly Capture[],
  asked: readonly string[] = [],
): string {
  const known = live(captures)

  return [
    'You are a silent observer of this session, not a participant. You have no tools. Answer straight away, without thinking it over, in the exact line format below and nothing else.',
    '',
    'Your job: decide whether the session so far contains anything that belongs in the team knowledge graph, i.e. something a DIFFERENT engineer or agent, in a DIFFERENT session weeks from now, would be worse off not knowing. Most checks should find nothing.',
    '',
    'Kinds:',
    '- decision: a choice between real alternatives that was actually made (by the human, or by the agent and not objected to), with its reason.',
    '- dead-end: an approach that was genuinely tried and failed or was abandoned, with why. The most valuable kind: it is lost unless captured now.',
    '- deferred: a specific piece of work that is still open when you answer and that someone could pick up: say what remains to be done and where. Something that broke and was then fixed, worked around or overtaken later in the session is not deferred.',
    '- question: something nobody in the session could answer that a teammate would know.',
    '',
    'Rules:',
    '- Each capture is ONE self-contained sentence or two: name the actual system, file or component; state the reason. No "this", "it", "the above". It must make sense with no access to this transcript.',
    '- Not captures: progress narration, what a file contains, routine steps, anything already recorded in code, commit messages or the repo docs, ideas merely floated, and plans not yet settled.',
    '- A decision still being debated is not a decision yet. Wait.',
    '- A status report is not a capture: what state a run, worker, machine or deploy was in, or what a log said, at some time on some date. This never excludes a dead-end: an approach, command or check that was tried and does not work is always worth capturing, stated as what does not work and why, not as a dated event.',
    '- If a deferred item listed below has since been done or made moot, retract it.',
    '- If a later part of the session reversed or refined a capture listed below, amend or retract it instead of adding a new one.',
    `- At most ${MAX_PER_CHECK} new captures. When in doubt, none.`,
    '',
    'Already captured this session (do not repeat):',
    known.length === 0
      ? '(nothing yet)'
      : known.map(one => `${one.n}. [${one.kind}] ${one.text}`).join('\n'),
    '',
    'Output, one item per line, any mix of:',
    'capture: <decision|dead-end|deferred|question> | <text>',
    'amend: <number> | <replacement text>',
    'retract: <number> | <why it no longer holds>',
    '',
    'or, if nothing clears the bar, exactly:',
    'capture: none',
    '',
    'Separately, and rarely: the team keeps a knowledge graph of past decisions, dead-ends, norms and open issues, and the agent has NOT been shown most of it. If the agent is, right now, at a point where that graph plausibly holds something that would change what it does next (it is about to choose between approaches the team has likely chosen between before, to try something that may be a known dead-end, to debug a failure that looks like a recurring one, or to change an area that likely has a standing rule) add ONE more line:',
    'need: <a one-line search query: the system or component by name, and the specific thing to look up>',
    'No need line when the agent is on routine work, when the session already shows it has the relevant history, or when the question is about the code and not about the team\'s history. Most checks have none.',
    asked.length === 0
      ? ''
      : `Already looked up this session (do not ask again): ${asked.join(' / ')}`,
  ].join('\n')
}

export type Candidate = {
  id: string
  title: string
  summary: string
  meta?: string
  date?: string
}

// `spor search` prints one "- **<id> — <title>** (<meta>): <summary>" line per
// entry. Gardener findings are bookkeeping, never worth an interruption.
export function parseSearch(stdout: string): Candidate[] {
  const out: Candidate[] = []

  for (const line of stdout.split('\n')) {
    const hit = /^- \*\*(\S+) — (.+?)\*\* \(([^)]*)\): (.*)$/.exec(line)
    if (hit === null) continue
    const [, id = '', title = '', meta = '', summary = ''] = hit
    if (id.startsWith('find-')) continue
    out.push({
      id,
      title,
      summary,
      meta,
      date: /\d{4}-\d{2}-\d{2}/.exec(meta)?.[0] ?? '',
    })
  }

  return out
}

// What the agent is handed: the entry's id and a dozen words of its title,
// never its body. A wrong pointer then costs one line.
export const MAX_POINTERS = 3
export function pointerText(one: Candidate): string {
  const words = one.title.split(/\s+/)
  const title = words.length > 12 ? `${words.slice(0, 12).join(' ')}…` : one.title

  return `Spor graph pointer: ${one.id} (${title}). It may bear on what you are doing now. Run \`spor get ${one.id}\` to read it if so; otherwise ignore it.`
}

// The second half of surfacing: the graph returned candidates for a need;
// decide which, if any, the agent is shown. Silence is the default.
export function buildSurfacePrompt(
  query: string,
  candidates: readonly Candidate[],
): string {
  return [
    'You are a silent observer of this session, not a participant. You have no tools. Answer straight away in the exact line format below and nothing else.',
    '',
    `The team knowledge graph was searched for: ${query}`,
    'It returned the entries below. Decide whether to interrupt the agent with any of them. Showing an entry costs the agent attention and context, so show one only if knowing it would change what the agent does next or stop it making a mistake. Being about the same topic is not enough. Do not show an entry the session already shows the agent knows, or one that only confirms what it is already doing.',
    '',
    candidates
      .map(one => `- ${one.id}: ${one.title}. ${one.summary}`)
      .join('\n'),
    '',
    'Output at most two lines:',
    'show: <entry id> | <one sentence: what the agent should do differently because of it>',
    '',
    'or, when none clears the bar (the usual case), exactly:',
    'show: none',
  ].join('\n')
}

export function parseSurface(
  reply: string,
  candidates: readonly Candidate[],
): { id: string; why: string }[] {
  const out: { id: string; why: string }[] = []

  for (const raw of reply.split('\n')) {
    const line = raw.trim()
    if (!line.toLowerCase().startsWith('show:')) continue
    const rest = line.slice(5).trim()
    const bar = rest.indexOf('|')
    if (bar < 0) continue
    const id = rest.slice(0, bar).trim().replace(/[`*]/g, '')
    const why = rest.slice(bar + 1).trim()
    if (why === '' || out.some(one => one.id === id)) continue
    if (candidates.some(one => one.id === id)) out.push({ id, why })
  }

  return out.slice(0, 2)
}

// The closing review. It reuses the check's own reply lines (amend, retract,
// "capture: none"), so parse() and apply() serve it unchanged; the caller
// drops any new capture it tries to add.
export function buildPrunePrompt(captures: readonly Capture[]): string {
  const known = live(captures)

  return [
    'You are a silent observer of this session, not a participant. You have no tools. Answer straight away in the exact line format below and nothing else.',
    '',
    'The session is ending. Below is everything noted for the team knowledge graph while it ran. Review the list once, as a whole, with hindsight. Keep an entry only if a DIFFERENT engineer or agent, weeks from now, would be worse off not knowing it.',
    '',
    'Retract an entry when:',
    '- it is a status report or a dated account of an incident (what failed, what a log said, what state a run, worker, machine or deploy was in at some time) with no lesson that outlives the incident;',
    '- the work it calls open was finished, or the problem it describes was fixed or overtaken, by the end of the session;',
    '- another entry says substantially the same thing (keep the better one);',
    '- the code, a commit message or the repo docs already record it.',
    '',
    'Amend an entry, instead of retracting it, when a lasting lesson is buried in an account of an incident: rewrite it as one or two timeless sentences saying what does not work, or what was chosen, and why, without the dates, run ids and blow-by-blow. Amend a kept entry to absorb a duplicate you retract.',
    '',
    'Do not add entries. Most entries of a short session should stand.',
    '',
    'Noted this session:',
    known.map(one => `${one.n}. [${one.kind}] ${one.text}`).join('\n'),
    '',
    'Output, one item per line, any mix of:',
    'amend: <number> | <replacement text>',
    'retract: <number> | <why>',
    '',
    'or, if every entry stands as written, exactly:',
    'capture: none',
  ].join('\n')
}

export type Parsed = {
  adds: { kind: CaptureKind; text: string }[]
  amends: { n: number; text: string }[]
  retracts: { n: number; why: string }[]
  needs: string[]
  isNone: boolean
}

export function parse(reply: string): Parsed {
  const out: Parsed = {
    adds: [],
    amends: [],
    retracts: [],
    needs: [],
    isNone: false,
  }

  for (const raw of reply.split('\n')) {
    const line = raw.trim()
    const at = line.indexOf(':')
    if (at < 0) continue
    const verb = line.slice(0, at).trim().toLowerCase()
    const rest = line.slice(at + 1).trim()
    const bar = rest.indexOf('|')
    const head = (bar < 0 ? rest : rest.slice(0, bar)).trim().toLowerCase()
    const body = bar < 0 ? '' : rest.slice(bar + 1).trim()

    if (verb === 'need' && rest !== '' && rest.toLowerCase() !== 'none') {
      if (out.needs.length === 0) out.needs.push(rest)
    } else if (verb === 'capture' && head === 'none') out.isNone = true
    else if (verb === 'capture' && body !== '') {
      const kind = KINDS.find(one => one === head)
      if (kind !== undefined) out.adds.push({ kind, text: body })
    } else if (verb === 'amend' && body !== '' && /^\d+$/.test(head))
      out.amends.push({ n: Number(head), text: body })
    else if (verb === 'retract' && /^\d+$/.test(head))
      out.retracts.push({ n: Number(head), why: body })
  }

  out.adds = out.adds.slice(0, MAX_PER_CHECK)

  return out
}

export function apply(
  captures: readonly Capture[],
  parsed: Parsed,
  trigger: string,
  at: number,
): { captures: Capture[]; added: number; amended: number; retracted: number } {
  let list = captures.map(one => ({ ...one }))
  let amended = 0
  let retracted = 0
  let added = 0

  for (const one of parsed.amends) {
    const hit = list.find(c => c.n === one.n && c.retracted === undefined)
    if (hit === undefined) continue
    hit.text = one.text
    hit.amended += 1
    amended += 1
  }

  for (const one of parsed.retracts) {
    const hit = list.find(c => c.n === one.n && c.retracted === undefined)
    if (hit === undefined) continue
    hit.retracted = one.why === '' ? 'retracted' : one.why
    retracted += 1
  }

  for (const one of parsed.adds) {
    if (list.some(c => norm(c.text) === norm(one.text))) continue
    list = [
      ...list,
      {
        n: list.length + 1,
        kind: one.kind,
        text: one.text,
        trigger,
        at,
        amended: 0,
      },
    ]
    added += 1
  }

  return { captures: list, added, amended, retracted }
}
