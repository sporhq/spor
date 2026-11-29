export type CaptureKind = 'decision' | 'dead-end' | 'deferred' | 'question'

export type Capture = {
  n: number
  kind: CaptureKind
  text: string
  trigger: string
  at: number
  amended: number
  retracted?: string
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
}

// `needs` is absent in state written before surfacing was added.
export type Shadow = { captures: Capture[]; checks: Check[]; needs?: Need[] }

declare module 'claude-code' {
  interface PluginState {
    'spor-live': { shadow: Shaped<Shadow> }
  }
}
