// The shapes the Hub answers with (serve.py, routines_report.py, registries/waiting.json, the key watcher's
// keys_status.json) and what the Routines pane takes from them. An unexpected shape throws: it must read as a failure, never as "nothing there".
import type { BadRoutine, Keys, Note, Proactive, Wait } from '../types'

export type Status = { label: string; name: string; state: string; exit: number | null; logAt: number | null; reason: string }
// `recovered` counts only for the silent verdict: the gap in runs is over.
export type Verdict = { verdict: string; why: string; lastRun: number | null; recovered: boolean }

const obj = (v: unknown): Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('неожиданный ответ')
  return v as Record<string, unknown>
}
const list = (v: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(v)) throw new Error('неожиданный ответ')
  return v.map(obj)
}
const text = (v: unknown) => (typeof v === 'string' ? v : '')
const num = (v: unknown) => (typeof v === 'number' ? v : null)

export const parseStatus = (body: unknown): Status[] =>
  list(body).map(r => ({
    label: text(r.label), name: text(r.name), state: text(r.state), exit: num(r.exit), logAt: num(r.log_mtime), reason: text(r.reason),
  }))

export const parseReport = (body: unknown): Map<string, Verdict> =>
  new Map(list(obj(body).routines).map(r => [text(r.label), {
    verdict: text(r.verdict), why: text(r.why), lastRun: num(r.last_run),
    recovered: r.gap != null && obj(r.gap).open === false,
  }]))

const stateWhy = (s: Status) =>
  s.reason || (s.state === 'not-loaded' ? 'Не загружена в launchd'
    : s.state === 'not-running' ? 'Сервис не запущен'
    : s.state === 'failed' ? `Последний запуск упал, код ${s.exit}` : s.state)

// Broken and silent routines, and how many are neither. Without the report only the launchd state is known.
export function sortRoutines(status: Status[], report: Map<string, Verdict> | null): { bad: BadRoutine[]; healthy: number } {
  const bad = status.flatMap((s): BadRoutine[] => {
    const r = report?.get(s.label)
    const kind = s.state !== 'ok' || r?.verdict === 'broken' ? 'broken' : r?.verdict === 'silent' ? (r.recovered ? 'recovered' : 'silent') : null
    return kind ? [{ name: s.name, kind, why: r?.why || stateWhy(s), lastRun: r?.lastRun ?? s.logAt }] : []
  })
  return { bad, healthy: status.length - bad.length }
}

export const parseImportant = (body: unknown): Note[] =>
  list(body).map(n => ({ ts: num(n.ts) ?? 0, text: text(n.text) })).sort((a, b) => b.ts - a.ts)

// The questions still waiting for an answer, and the newest run that found something (most say there is nothing new).
// A run with a non-zero exit code carries an error instead of a finding.
export const parseProactive = (body: unknown): Proactive => ({
  pending: list(obj(body).pending).map(q => ({ ts: num(q.ts) ?? 0, text: text(q.question) || text(q.what) })),
  finding: latestFinding(body),
})

const firstParagraph = (s: string) => s.trim().split(/\n\s*\n/)[0] ?? ''

const latestFinding = (body: unknown): Note | null =>
  list(obj(body).runs)
    .filter(r => r.empty !== true && !num(r.rc) && text(r.text).trim())
    .map(r => ({ ts: num(r.ts) ?? 0, text: firstParagraph(text(r.text)) }))
    .sort((a, b) => b.ts - a.ts)[0] ?? null

export const openWaits = (body: unknown): Wait[] =>
  list(obj(body).waits).filter(w => !w.done).map(w => ({ who: text(w.who), what: text(w.what) }))

export function parseKeys(body: unknown): Keys {
  const keys: Keys = { alarms: [], ok: 0, unknown: 0, checkedAt: null }
  for (const k of list(body)) {
    const state = k.state
    if (state === 'ok') keys.ok += 1
    else if (state === 'unknown') keys.unknown += 1
    else if (state === 'soon' || state === 'expired' || state === 'dead') {
      keys.alarms.push({ name: text(k.name), state, daysLeft: num(k.days_left), error: text(k.error) })
    } else throw new Error('неожиданный ответ')
    const at = Date.parse(text(k.checked_at))
    if (!Number.isNaN(at)) keys.checkedAt = Math.min(at, keys.checkedAt ?? at)
  }
  return keys
}
