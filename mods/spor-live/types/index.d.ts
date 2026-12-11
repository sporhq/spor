// 'answer' is a fact, answer or decision a named person outside the session gave,
// relayed by the user. It is written as a decision node.
export type CaptureKind = 'decision' | 'dead-end' | 'deferred' | 'question' | 'answer'

export type Capture = {
  n: number
  kind: CaptureKind
  text: string
  trigger: string
  at: number
  amended: number
  retracted?: string
  // The open question node an answer closes, when the fork could name it.
  answers?: string
  // Set once the capture is in the graph; absent while in shadow or on failure.
  nodeId?: string
  // An existing graph node that already records this fact: nothing was
  // written, and amends and retracts leave that node alone.
  matchedId?: string
  writeError?: string
}

export type Check = {
  trigger: string
  outcome: string
  added: number
  amended: number
  retracted: number
  latencyMs: number
  outputTokens: number
  cacheReadTokens: number
  uncachedInputTokens: number
  at: number
}

// A lookup the fork asked for: what it would have searched the graph for.
export type Need = {
  query: string
  trigger: string
  at: number
  // How many entries the search returned, and the ids pointed out to the agent.
  found?: number
  shown?: string[]
  failed?: string
  // The context window it was asked in (Shadow.window), and the characters of
  // pointer text it put in that window.
  window?: number
  chars?: number
}

// `needs` is absent in state written before surfacing was added.
// `window` counts compactions; absent means 0. Pointers are budgeted, and an
// entry is shown once, per window: a compaction can drop what the agent saw.
export type Shadow = { captures: Capture[]; checks: Check[]; needs?: Need[]; window?: number }

declare module 'claude-code' {
  interface PluginState {
    'spor-live': { shadow: Shaped<Shadow> }
  }
}
