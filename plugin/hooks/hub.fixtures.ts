// Responses of the Hub API and the waits registry, in the shape recorded from the real ones and trimmed.
// Names and texts are replaced: this repository is public.

export const STATUS = [
  { label: 'com.example.mail', name: 'Mail monitor', state: 'ok', exit: 0, pid: null, log_mtime: 1797889220 },
  { label: 'com.example.dashboard', name: 'Dashboard', state: 'ok', exit: -15, pid: 37296 },
  { label: 'com.example.sync', name: 'Gym sync', state: 'failed', exit: 1, pid: null, log_mtime: 1797890411 },
  { label: 'com.example.watch', name: 'Vacancy watch', state: 'ok', exit: 0, pid: null },
]

const entry = (label: string, name: string, verdict: string, why: string | null, lastRun: number | null) => ({
  label, name, about: null, kind: 'job', tracked: lastRun !== null, waits: false, runs: null, failures: null,
  found: null, findings: [], last_run: lastRun, last_found: null, gap: null, cost: null, since: null, verdict, why,
})

export const REPORT = {
  days: 7,
  from: 1797288000,
  now: 1797892800,
  routines: [
    entry('com.example.mail', 'Mail monitor', 'silent', 'WHY-SILENT', 1797889220),
    entry('com.example.dashboard', 'Dashboard', 'ok', null, null),
    entry('com.example.sync', 'Gym sync', 'broken', 'WHY-BROKEN', null),
    entry('com.example.watch', 'Vacancy watch', 'new', 'WHY-NEW', null),
  ],
  undescribed: [],
}

export const IMPORTANT = [
  { id: '2c3bcb67070c0ac3', ts: 1797884820, from: '', title: '', text: 'NOTICE-ONE' },
  { id: '376c5d9fce082abc', ts: 1797884821, from: '', title: '', text: 'NOTICE-TWO' },
]

const run = (ts: number, text: string, empty: boolean) =>
  ({ id: `run-${ts}`, ts, mode: 'pulse', text, empty, seconds: 9, cost: 0.2 })

export const FEED = {
  runs: [
    run(1797881400, 'EMPTY-NEWEST', true),
    run(1797859800, 'FINDING-OLDER', false),
    run(1797870600, 'FINDING-LATEST', false),
  ],
  pending: [
    { qid: '59a94a09', action: 'life-planner-task', ts: 1797890280, question: 'QUESTION-OPEN', what: 'UNUSED-WHAT' },
    { qid: '1c2d3e4f', action: 'life-planner-task', ts: 1797890000, question: '', what: 'FALLBACK-WHAT' },
  ],
  last_run: 1797881400,
}

const wait = (id: string, what: string, done: unknown) =>
  ({ id, project: 'demo', who: 'Someone', what, since: '2026-12-15', touched: '2026-12-15', ref: null, done })

export const WAITING = {
  waits: [wait('w1', 'WAIT-OPEN', null), wait('w2', 'WAIT-CLOSED', { date: '2026-12-16', note: 'answered' }), wait('w3', 'WAIT-SECOND', null)],
}

const key = (name: string, state: string, days_left: number | null, error: string | null, checked_at = '2026-12-20T09:00:00Z') =>
  ({ name, kind: 'token', expires: null, days_left, state, error, checked_at })

export const KEYS = [
  key('KEY-SOON', 'soon', 6, null),
  key('KEY-EXPIRED', 'expired', -3, null),
  key('KEY-DEAD', 'dead', null, 'REASON-DEAD'),
  key('KEY-FINE', 'ok', 200, null),
  key('KEY-GOOD', 'ok', null, null),
  key('KEY-MYSTERY', 'unknown', null, 'REASON-UNKNOWN'),
]
