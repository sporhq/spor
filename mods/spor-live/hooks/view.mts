// The pure half of the UI: what the band and the pane show, and how each
// capture kind looks. Colours are theme keys, so both the terminal and the
// desktop app draw them in the person's own light or dark theme.
import type { Capture, CaptureKind, Need, Shadow } from '../types'

export type Look = { glyph: string; label: string; color: string }

export const KIND_LOOK: Record<CaptureKind, Look> = {
  decision: { glyph: '◆', label: 'decision', color: 'suggestion' },
  answer: { glyph: '✦', label: 'answer', color: 'success' },
  'dead-end': { glyph: '⊘', label: 'dead end', color: 'error' },
  deferred: { glyph: '↷', label: 'deferred', color: 'warning' },
  question: { glyph: '?', label: 'question', color: 'merged' },
}

export const MARK = '◈'

export type Summary = {
  written: number
  failed: number
  // Already in the graph under another node: linked, not written.
  known: number
  retracted: number
  // Captures still waiting for a write (shadow mode, or a check in flight).
  unwritten: number
  pointers: number
  lookups: number
  checks: number
  latest?: Capture
  outputTokens: number
  uncachedTokens: number
}

export function summarize(value: Shadow): Summary {
  const live = value.captures.filter(one => one.retracted === undefined)
  const needs: readonly Need[] = value.needs ?? []

  return {
    written: live.filter(one => one.nodeId !== undefined).length,
    failed: live.filter(one => one.writeError !== undefined).length,
    known: live.filter(one => one.matchedId !== undefined).length,
    retracted: value.captures.length - live.length,
    unwritten: live.filter(
      one => one.nodeId === undefined && one.writeError === undefined && one.matchedId === undefined,
    ).length,
    pointers: needs.reduce((sum, one) => sum + (one.shown ?? []).length, 0),
    lookups: needs.length,
    checks: value.checks.length,
    latest: live[live.length - 1],
    outputTokens: value.checks.reduce((sum, one) => sum + one.outputTokens, 0),
    uncachedTokens: value.checks.reduce((sum, one) => sum + one.uncachedInputTokens, 0),
  }
}

// 14:03, in the machine's own time zone.
export function clock(at: number): string {
  const when = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')

  return `${two(when.getHours())}:${two(when.getMinutes())}`
}

// 1234 -> 1.2k
export function compact(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`
}
