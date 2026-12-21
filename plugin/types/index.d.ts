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

// One block of the Routines pane: what was read, or why it could not be.
export type HubBlock<T> = { data: T } | { error: string }
export type BadRoutine = { name: string; kind: 'broken' | 'silent'; why: string; lastRun: number | null }
// `silentUnknown`: the Hub gave no report, so only the launchd state was judged.
export type Routines = { bad: BadRoutine[]; healthy: number; silentUnknown?: boolean }
export type Note = { ts: number; text: string }
export type Wait = { who: string; what: string }
export type Proactive = { pending: Note[]; finding: Note | null }
export type HubSnapshot = {
  at: number
  routines: HubBlock<Routines>
  important: HubBlock<Note[]>
  proactive: HubBlock<Proactive>
  waits: HubBlock<Wait[]>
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
      hub: HubSnapshot | null
    }
  }
}
