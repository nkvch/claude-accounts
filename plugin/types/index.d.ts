// One entry of state/limits.json, written by the app's main process.
export type Probe = {
  five?: number | null
  seven?: number | null
  fiveReset?: number | null
  sevenReset?: number | null
  error?: string
  detail?: string
  unknown?: boolean
  status?: string
  at?: number
  // With `error`: when the numbers above were last good (a failed check keeps them).
  okAt?: number
}

export type MovePhase = 'on' | 'moving' | 'waiting' | 'refused'

// state/running/<sid>.json, written by the app's main process; `at` is read by `acct` only.
export type MoveStatus = {
  account: string
  wanted: string
  phase: MovePhase
  code: string
  detail: string
}

declare module 'claude-code' {
  interface PluginState {
    subscriptions: {
      account: string
      picked: string
      limits: Record<string, Probe>
      limitsText: string
      checkedAt: number
      sizes: Record<string, number>
      labels: Record<string, string>
      notes: Record<string, string>
      plans: Record<string, string>
      autoPlace: string
      barScale: string
      status: MoveStatus | null
    }
  }
}
