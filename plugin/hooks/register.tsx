import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { MovePhase, MoveStatus, Probe } from '../types'

// The patched app (claude-accounts) tells every session where its code and config are
// (CLAUDE_ACCOUNTS_APP / CLAUDE_ACCOUNTS_HOME) and which subscription it was started on (CC_ACCOUNT;
// unset = the desktop login). CC_ACCOUNT is stale after a move; the app's status file is not.
const PANE = 'subscriptions'
const TITLE = 'Subscriptions'
// The row above the message box of a chat with no message yet. The app seats no side pane there until a button
// of the plugin's own row is pressed, so the subscriptions are offered in the row itself.
export const DRAFT_ROW = 'above-prompt-draft'
const where = { app: '', home: '', sid: '' }
const ACCT = () => `${where.app}/acct`
const ACCOUNTS = () => `${where.home}/accounts.json`
const ADD_PY = () => `${where.app}/add_subscription.py`
// The one shared source of the numbers: the app's main process probes every subscription and writes this file.
const LIMITS = () => `${where.home}/state/limits.json`
// acct writes this chat's choice here (session id -> account name) before the app restarts the chat on it.
const OVERRIDES = () => `${where.home}/state/overrides.json`
// The app writes here what this chat's process runs on and how a move is going.
const RUNNING = () => `${where.home}/state/running/${where.sid}.json`
const SESSION_ID = /^local_[0-9a-f-]+$/
const FOLLOW_EVERY_MS = 300
const FOLLOW_FOR_MS = 60 * 1000
export const WATCH_EVERY_MS = 20 * 1000
// Numbers older than this are shown as not live. Same value as LIMITS_FRESH_MS in app/logic.js, which the plugin cannot import.
export const LIMITS_FRESH_MS = 30 * 60 * 1000
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
// The empty part of a bar: a faint grey that reads on a light and a dark theme alike.
const TRACK = '#8080802e'
// The even-pace mark: blue, so it stands out against a green, amber or red fill.
const MARK = '#2f6fed'
// The fill of numbers that are not live: grey, so they do not read as a pace.
const STALE_FILL = '#80808099'
// The narrowest a bar is drawn, in percent of the pane, so a tiny plan stays visible and readable.
const MIN_BAR = 4
const WINDOW_MS = { five: 5 * 3600 * 1000, seven: 7 * 86400 * 1000 }
// The colour says the pace: what is left against how much of the window is left.
// Ahead of an even spend is green, a little behind is amber, far behind is red.
const pace = (left: number, timeLeft: number) =>
  left >= timeLeft ? 'success' : left >= timeLeft * 0.7 ? 'warning' : 'error'

const account = atom({ plugin: 'subscriptions', key: 'account' } as const, 'default')
// The last pick: the chat runs on `account` until the app has moved it.
const picked = atom({ plugin: 'subscriptions', key: 'picked' } as const, 'default')
// state/limits.json as last read (by account name), and its text, to see whether the file changed.
const limits = atom({ plugin: 'subscriptions', key: 'limits' } as const, {})
const limitsText = atom({ plugin: 'subscriptions', key: 'limitsText' } as const, '')
const checkedAt = atom({ plugin: 'subscriptions', key: 'checkedAt' } as const, 0)
// Each plan's size in "times Pro usage per week" (accounts.json `proX`): bars are drawn to scale and it is shown as text next to the name.
const sizes = atom({ plugin: 'subscriptions', key: 'sizes' } as const, {})
// Each account's name and an optional note under it (accounts.json `label`, `note`).
const labels = atom({ plugin: 'subscriptions', key: 'labels' } as const, {})
const notes = atom({ plugin: 'subscriptions', key: 'notes' } as const, {})
// Each account's plan name (accounts.json `plan`, e.g. "Pro", "Ultra").
const plans = atom({ plugin: 'subscriptions', key: 'plans' } as const, {})

// `acct auto`: 'on' or 'off' (whether new chats are placed on a subscription automatically), 'unknown' when
// reading it failed, '' until read.
// How wide each bar is drawn (accounts.json `barScale`): "adaptive" (default) to the plan's size, "independent" every bar full width.
const barScale = atom({ plugin: 'subscriptions', key: 'barScale' } as const, 'adaptive')
const autoPlace = atom({ plugin: 'subscriptions', key: 'autoPlace' } as const, '')
const status = atom({ plugin: 'subscriptions', key: 'status' } as const, null)

// "5 min ago", "3 h ago", "2 d ago"
const ago = (ms: number) => {
  const min = Math.max(0, Math.round(ms / 60000))
  return min < 60 ? `${min} min ago` : min < 1440 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} d ago`
}
// Words of a command line, split the way a shell does for simple words: spaces separate, quotes group.
export const splitArgs = (line: string) =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3])

const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
// 16:00 · Wed 03:00
const when = (ms: number) => {
  const d = new Date(ms)
  return d.toDateString() === new Date().toDateString() ? hm(d) : `${DAYS[d.getDay()]} ${hm(d)}`
}

// Why a move waits or was refused, by the status file's `code`; `to` was picked, the chat runs on `on`.
type Words = (to: string, on: string, detail: string) => string
const tail = (detail: string) => (detail ? `: ${detail}` : '')
const http = (detail: string) => (detail ? ` (${detail})` : '')
const WAITING: Record<string, Words> = {
  busy: to => `Moves to ${to} when this answer ends`,
  login: (to, on, d) => `${to} refuses its login${http(d)}, trying again. On ${on} for now`,
  'no-token': (to, on) => `${to} has no saved login yet. On ${on} for now`,
  'no-answer': to => `This chat has not answered yet, still moving to ${to}`,
  'no-process': to => `Moves to ${to} once this chat starts`,
  'phone-link': to => `Moving to ${to} waits while Remote Control is on`,
  error: (to, _, d) => `Can't move to ${to} yet${tail(d)}`,
}
const REFUSED: Record<string, Words> = {
  busy: (_, on) => `This chat is busy, staying on ${on}`,
  login: (to, on, d) => `${to} refuses its login${http(d)}, staying on ${on}`,
  'no-token': (to, on) => `${to} has no saved login, staying on ${on}`,
  'no-answer': to => `This chat did not answer. It moves to ${to} the next time it starts`,
  'no-process': (to, on) => `This chat could not start on ${to}, staying on ${on}`,
  'phone-link': (to, on) => `Moving to ${to} would cut Remote Control, staying on ${on}`,
  error: (to, on, d) => `Could not move to ${to}${tail(d)}. Staying on ${on}`,
}

// The line under "This chat runs on", or null when the chat runs on what was picked.
function moveLine(s: MoveStatus | null, wanted: string, runs: string, nameOf: (k: string) => string) {
  const to = nameOf(wanted)
  // The file speaks of the pick it knows; a newer pick is still on its way.
  if (s?.wanted === wanted) {
    if (s.phase === 'on') return null
    if (s.phase !== 'moving') {
      const words = (s.phase === 'waiting' ? WAITING : REFUSED)[s.code]
      const why = s.detail || s.code
      const other = s.phase === 'waiting' ? `${to} has to wait (${why})` : `Not moving to ${to} (${why}), staying on ${nameOf(runs)}`
      return { kind: s.phase, text: words ? words(to, nameOf(runs), s.detail) : other }
    }
  } else if (wanted === runs) return null
  return { kind: 'moving', text: `Moving to ${to}…` }
}

const PHASES: readonly string[] = ['on', 'moving', 'waiting', 'refused'] satisfies MovePhase[]
// Throws on a file that is not a whole status.
function parseStatus(text: string): MoveStatus {
  const v: unknown = JSON.parse(text)
  const o = (v ?? {}) as Record<string, unknown> // every field is checked below
  const { account: runs, wanted, phase, code, detail } = o
  if (typeof runs !== 'string' || !runs || typeof wanted !== 'string' || !wanted || typeof phase !== 'string' || !PHASES.includes(phase)) {
    throw new Error('not a status')
  }
  return { account: runs, wanted, phase: phase as MovePhase, code: typeof code === 'string' ? code : '', detail: typeof detail === 'string' ? detail : '' } // phase is one of PHASES
}

let seenStatus = ''
// The name of a press `acct` has not answered yet: an older status must not take the pick back.
let asked = ''
// Puts the status file into the pane when its text changed (`again` puts it anyway) and returns the
// last good one; null when this chat never had a readable file.
async function readStatus($: EngineInterface, again = false): Promise<MoveStatus | null> {
  if (demo || !SESSION_ID.test(where.sid)) return null
  try {
    const text = await $.fs.read(RUNNING())
    if (typeof text !== 'string') return await read($, status)
    const s = parseStatus(text)
    if (again || text !== seenStatus) {
      seenStatus = text
      await update($, status, () => s)
      await update($, account, () => s.account)
      if (!asked || s.wanted === asked) await update($, picked, () => s.wanted)
    }
    return s
  } catch (err) {
    $.ui.log(`subscriptions: status file not read: ${String(err)}`, { to: 'debug' })
    return read($, status)
  }
}

// One loop follows a move closely after a press; the 20 s tick takes over when it ends.
let following: Timer | null = null
let stepsLeft = 0
async function followStep($: EngineInterface) {
  const press = presses
  const s = await readStatus($)
  const settled = !asked && (!s || (s.wanted === (await read($, picked)) && (s.phase === 'on' || s.phase === 'refused')))
  if (press !== presses) return // a newer press is followed by the same loop
  if (settled || --stepsLeft <= 0) {
    following?.cancel()
    following = null
  }
}
function follow($: EngineInterface) {
  stepsLeft = FOLLOW_FOR_MS / FOLLOW_EVERY_MS
  following ??= $.clock.every(FOLLOW_EVERY_MS, () => void followStep($))
}

let presses = 0
// Runs `acct <name>` and shows the move at once. `latest` is false when a later press has taken over.
async function runMove($: EngineInterface, name: string) {
  const press = ++presses
  const before = await read($, picked)
  asked = name
  if ((await read($, labels))[name] !== undefined) await update($, picked, () => name)
  follow($)
  const settle = async (moved: boolean) => {
    asked = ''
    const s = await readStatus($, true)
    if (moved) await update($, picked, () => name)
    else if (s?.wanted !== name) await update($, picked, () => before)
    return s
  }
  try {
    const run = await $.process.run([ACCT(), name], { timeoutMs: 15000 })
    const moved = run.exitCode === 0 && run.stdout.includes('->')
    if (press !== presses) return { run, moved, latest: false, status: null }
    return { run, moved, latest: true, status: await settle(moved) }
  } catch (err) {
    if (press === presses) await settle(false)
    throw err
  }
}

// A press on a subscription, in the pane or in the new chat's row: moves the chat and says how it went.
async function pickAccount($: EngineInterface, name: string, nameOf: (k: string) => string) {
  try {
    const { run, moved, latest, status: s } = await runMove($, name)
    if (!latest) return
    if (!moved) $.ui.toast((run.stderr || run.stdout).trim())
    else if (s?.wanted !== name) $.ui.toast(`${nameOf(name)} is picked, this chat has not moved yet`)
    else $.ui.toast(moveLine(s, name, s.account, nameOf)?.text ?? `This chat now runs on ${nameOf(name)}`)
  } catch (err) {
    $.ui.toast(`Could not switch to ${nameOf(name)}: ${String(err)}`)
  }
}

// "12% left" by the tighter of the two limits, or '' when there are no live numbers to go by.
function leftText(p: Probe | undefined, now: number) {
  if (p?.error) return "can't check"
  if (!p || (typeof p.at === 'number' && now - p.at > LIMITS_FRESH_MS)) return ''
  const windows = [[p.five, p.fiveReset], [p.seven, p.sevenReset]] as const
  // A window past its reset is over: its old percent says nothing.
  const used = windows.flatMap(([pct, reset]) => (pct == null || (reset && reset <= now) ? [] : [pct]))
  return used.length ? `${100 - Math.max(0, Math.min(100, Math.round(Math.max(...used))))}% left` : ''
}

// The accounts list as last read: when it changes (a subscription added), read the config and the
// numbers again at once instead of waiting for the next tick.
let seenAccounts = ''
async function watchAccounts($: EngineInterface) {
  try {
    const text = await $.fs.read(ACCOUNTS())
    if (seenAccounts && text !== seenAccounts) {
      void load($)
      void readAuto($)
    }
    seenAccounts = text
  } catch (err) {
    $.ui.log(`subscriptions: accounts.json not read: ${String(err)}`, { to: 'debug' })
  }
  await readLimits($)
  await readStatus($)
  await readPick($)
  // Marks that depend on the age of the numbers are worked out while drawing, so draw again on every tick.
  try {
    $.ui.invalidate('ui.render')
  } catch (err) {
    $.ui.log(`subscriptions: redraw not asked for: ${String(err)}`, { to: 'debug' })
  }
}

// What this chat is set to run on, as `acct` wrote it to overrides.json, so a move made from the terminal
// or by /acct shows in the pane. Read only when the file's text changed: the pane's own pick stands until then.
let seenOverrides = ''
async function readPick($: EngineInterface) {
  try {
    if (!where.sid) return
    const text = await $.fs.read(OVERRIDES())
    if (text === seenOverrides) return
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    seenOverrides = text
    const name = (parsed as Record<string, unknown>)[where.sid]
    if (typeof name === 'string' && name) await update($, picked, () => name)
  } catch (err) {
    $.ui.log(`subscriptions: overrides.json not read: ${String(err)}`, { to: 'debug' })
  }
}

// Screenshot mode: HOME/demo.json replaces every number and name with made-up ones (see
// demo.example.json; reset times are given in hours from now, so a screenshot always looks right).
type Demo = {
  account: string
  accounts: Record<string, { proX?: number; plan?: string; label?: string; note?: string }>
  mine: { kind: string; percentUsed: number; resetsInHours: number }[]
  others: Record<string, { label: string; five: number | null; seven: number; fiveInHours?: number; sevenInHours: number }>
}
let demo = false

async function readDemo($: EngineInterface): Promise<Demo | null> {
  let text: string
  try {
    text = await $.fs.read(`${where.home}/demo.json`)
  } catch (err) {
    $.ui.log(`subscriptions: no demo.json: ${String(err)}`, { to: 'debug' })
    return null
  }
  try {
    return JSON.parse(text) as Demo
  } catch (err) {
    $.ui.log(`subscriptions: demo.json is not valid JSON, showing the real numbers: ${String(err)}`, { to: 'debug' })
    return null
  }
}

// Every `acct auto` call (read or press) takes a number; an answer is taken only from the latest one, so a slow
// read that comes back after a press cannot put the old state back.
let autoSeq = 0
const autoState = (out: string) => (out.trim() === 'on' || out.trim() === 'off' ? out.trim() : 'unknown')

// Returns why the read failed (for a toast), or null when it worked or its answer was already stale.
async function readAuto($: EngineInterface): Promise<string | null> {
  const seq = ++autoSeq
  const fail = async (why: string) => {
    $.ui.log(`subscriptions: acct auto failed: ${why}`, { to: 'debug' })
    if (seq !== autoSeq) return null
    try {
      await update($, autoPlace, () => 'unknown')
    } catch (err) {
      $.ui.log(`subscriptions: acct auto state not stored: ${String(err)}`, { to: 'debug' })
    }
    return why
  }
  try {
    const { exitCode, stdout, stderr } = await $.process.run([ACCT(), 'auto'], { timeoutMs: 15000 })
    if (exitCode !== 0) return await fail(stderr.trim())
    const state = autoState(stdout)
    if (state === 'unknown') return await fail(`unexpected output ${JSON.stringify(stdout.trim())}`)
    if (seq === autoSeq) await update($, autoPlace, () => state)
    return null
  } catch (err) {
    return await fail(String(err))
  }
}

async function loadConfig($: EngineInterface) {
  try {
    if (!where.app) return
    const d = await readDemo($)
    if (demo && !d) {
      // Leaving demo mode: forget the made-up numbers and the file text, so the file is read again even if it did not change.
      await update($, limits, () => ({}))
      await update($, limitsText, () => '')
      await update($, checkedAt, () => 0)
      seenStatus = ''
    }
    demo = !!d
    const at = (h?: number) => (h == null ? null : Date.now() + h * 3600 * 1000)
    if (d) {
      await update($, account, () => d.account)
      await update($, picked, () => d.account)
      const win = (kind: string) => d.mine.find(w => w.kind === kind)
      const mineNow: Record<string, Probe> = d.mine.length === 0 ? {} : {
        [d.account]: {
          five: win('five_hour')?.percentUsed ?? null, seven: win('seven_day')?.percentUsed ?? null,
          fiveReset: at(win('five_hour')?.resetsInHours), sevenReset: at(win('seven_day')?.resetsInHours),
        },
      }
      await update($, limits, () => ({
        ...mineNow,
        ...Object.fromEntries(Object.entries(d.others).map(([k, o]) =>
          [k, { five: o.five, seven: o.seven, fiveReset: at(o.fiveInHours), sevenReset: at(o.sevenInHours) }])),
      }))
      await update($, checkedAt, () => Date.now())
    }
    const cfg = d ?? JSON.parse(await $.fs.read(ACCOUNTS())) as { barScale?: unknown; accounts: Record<string, { proX?: number; plan?: string; label?: string; note?: string }> }
    const each = <T,>(f: (k: string, a: { proX?: number; plan?: string; label?: string; note?: string }) => T) =>
      Object.fromEntries(Object.entries(cfg.accounts).map(([k, a]) => [k, f(k, a)]))
    await update($, barScale, () => ((cfg as { barScale?: unknown }).barScale === 'independent' ? 'independent' : 'adaptive'))
    await update($, sizes, () => Object.fromEntries(Object.entries(cfg.accounts).flatMap(([k, a]) => (a.proX == null ? [] : [[k, a.proX]]))))
    await update($, plans, () => Object.fromEntries(Object.entries(cfg.accounts).flatMap(([k, a]) => (a.plan ? [[k, a.plan]] : []))))
    await update($, labels, () => each((k, a) => a.label ?? (k === 'default' ? 'Desktop login' : k)))
    await update($, notes, () => each((_, a) => a.note ?? ''))
  } catch (err) {
    $.ui.log(`subscriptions: reading the config failed: ${String(err)}`, { to: 'debug' })
  }
}

// Every chat shows the same numbers because they all come from state/limits.json, which the app's main
// process refreshes for all subscriptions (logic.js refreshLimits). Atoms change only when the text did.
async function readLimits($: EngineInterface) {
  try {
    if (!where.app || demo) return
    const text = await $.fs.read(LIMITS())
    if (typeof text !== 'string') {
      $.ui.log('subscriptions: limits.json is not there yet', { to: 'debug' })
      return
    }
    if (text === (await read($, limitsText))) return
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    const file = parsed as Record<string, Probe>
    await update($, limits, () => file)
    await update($, checkedAt, () => Math.max(0, ...Object.values(file).map(p => (typeof p?.at === 'number' ? p.at : 0))))
    await update($, limitsText, () => text)
  } catch (err) {
    $.ui.log(`subscriptions: limits.json not read: ${String(err)}`, { to: 'debug' })
  }
}

async function load($: EngineInterface) {
  await loadConfig($)
  await readLimits($)
}

async function readEnv($: EngineInterface) {
  where.app = (await $.env.get('CLAUDE_ACCOUNTS_APP')) ?? ''
  where.home = (await $.env.get('CLAUDE_ACCOUNTS_HOME')) ?? ''
  where.sid = (await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')) ?? ''
}

// Set when the 20 s tick runs. After a plugin reload there is no session.start, so the pane starts it itself.
let armed = false
const arm = ($: EngineInterface) => {
  armed = true
  $.clock.every(WATCH_EVERY_MS, () => void watchAccounts($))
}

const openPane = ($: EngineInterface) =>
  $.ui.open({ id: PANE, title: TITLE }).catch((err: unknown) => {
    $.ui.log(`subscriptions: pane not opened: ${String(err)}`, { to: 'debug' })
  })

// Reads this chat's subscription and the shared files and starts the tick; `fresh` is a new chat, not a reloaded plugin.
async function begin($: EngineInterface, fresh: boolean) {
  await readEnv($)
  seenStatus = ''
  if (!(await readStatus($, true))) {
    const acct = (await $.env.get('CC_ACCOUNT')) ?? 'default'
    await update($, account, () => acct)
    if (fresh) await update($, picked, () => acct)
  }
  if (fresh) void openPane($)
  void load($)
  void readAuto($)
  void readPick($)
}

// A add-subscription run in flight: a second press waits for it.
let adding = false

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'limits', description: 'Show the subscriptions pane' })
    await $.command.register({ name: 'acct', description: 'Show or switch this chat\'s subscription by its name in accounts.json (no model call)' })
    seenOverrides = ''
    armed = true
    await begin($, true)
    arm($)
    return started
  })

  // The open at session.start is unasked, so a chat narrower than the engine's floor (144 columns, 110 once
  // opened by hand) keeps the pane open but undrawn, and the desktop shows its own launcher instead.
  // An open made while the person sends a prompt counts as theirs and is drawn at any width.
  // A pane the person closed is no longer listed, so it stays closed.
  // The prompt goes on whatever happens here.
  on('prompt.submit', async ($, e, next) => {
    if (!e.isMeta) {
      try {
        const waiting = (await $.ui.panes()).some(p => p.id === PANE && !p.isPlaced)
        if (waiting) void openPane($)
      } catch (err) {
        $.ui.log(`subscriptions: panes not listed: ${String(err)}`, { to: 'debug' })
      }
    }
    return next(e)
  })

  on('command.run', { command: 'limits' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    void load($)
    return { text: 'Subscriptions pane opened.' }
  })

  // Runs locally, without the model, so it works when the current subscription is out of limit.
  on('command.run', { command: 'acct' }, async ($, e) => {
    try {
      const argv = splitArgs(e.args)
      const [name] = argv
      const isMove = argv.length === 1 && name !== undefined && name !== 'auto' && name !== 'scale'
      const { stdout, stderr } = isMove ? (await runMove($, name)).run : await $.process.run([ACCT(), ...argv], { timeoutMs: 15000 })
      return { text: (stdout || stderr).trim() }
    } catch (err) {
      return { text: `acct failed: ${String(err)}` }
    }
  })

  on('ui.render', { component: 'AbovePrompt', requestId: DRAFT_ROW }, async ($, e, next) => {
    const names = await read($, labels)
    if (!where.app || Object.keys(names).length < 2) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const nameOf = (k: string) => names[k] ?? k
    const shown = await read($, picked)
    const probes = await read($, limits)
    const now = Date.now()
    const line = moveLine(await read($, status), shown, await read($, account), nameOf)
    return (
      <Box flexDirection="column" gap="xs">
        <Box flexDirection="row" flexWrap="wrap" alignItems="center" gap="sm">
          {Object.keys(names).map(k => (
            <Button key={`draft-${k}`} label={[`${k === shown ? '✓ ' : ''}${nameOf(k)}`, leftText(probes[k], now)].filter(Boolean).join(' · ')}
              variant="secondary" onPress={() => (k === shown ? openPane($) : pickAccount($, k, nameOf))} />
          ))}
          <Button key="draft-details" label="Subscriptions" plain dimColor onPress={() => openPane($)} />
        </Box>
        {line && line.kind !== 'moving' && <Text size="footnote" color="warning">{line.text}</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    const Select = 'Select' in ui ? ui.Select : undefined
    if (!where.app) await readEnv($)
    if (!where.app) {
      return <Text size="footnote" dimColor>This chat does not run in Claude Accounts. Open Claude through Claude Launcher.</Text>
    }
    if (!armed) {
      armed = true
      $.clock.after(0, () => { arm($); void begin($, false) })
    }
    const acct = await read($, account)
    const shown = await read($, picked)
    const probes = await read($, limits)
    const checked = await read($, checkedAt)
    const scale = await read($, sizes)
    const independent = (await read($, barScale)) === 'independent'
    const names = await read($, labels)
    const nameOf = (k: string) => names[k] ?? k
    const noteOf = await read($, notes)
    const planNames = await read($, plans)
    const sized = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    const biggest = Math.max(1, ...Object.values(scale).filter(sized))
    // A plan with no usable size in accounts.json gets the full width rather than a guess.
    const barOf = (k: string) => {
      if (independent) return 100
      const x = scale[k]
      return sized(x) ? Math.max(MIN_BAR, Math.round((x / biggest) * 100)) : 100
    }
    // "Ultra · 10x", "Pro", "10x" or nothing: only what accounts.json says.
    const planOf = (k: string) => [planNames[k], scale[k] != null ? `${scale[k]}x` : ''].filter(Boolean).join(' · ')

    const auto = await read($, autoPlace)

    const now = Date.now()
    const moveHere = (name: string) => () => pickAccount($, name, nameOf)
    const flipAuto = async () => {
      if (auto === 'unknown') {
        const why = await readAuto($)
        if (why != null) $.ui.toast(`Could not read the auto-placement state${why ? `: ${why}` : ''}`)
        return
      }
      const next = auto === 'on' ? 'off' : 'on'
      const seq = ++autoSeq
      try {
        const { exitCode, stdout, stderr } = await $.process.run([ACCT(), 'auto', next], { timeoutMs: 15000 })
        if (exitCode !== 0) $.ui.toast((stderr || stdout).trim() || `acct auto ${next} exited with code ${exitCode}`)
        else if (seq === autoSeq) await update($, autoPlace, () => autoState(stdout))
      } catch (err) {
        $.ui.toast(`Could not change auto-placement: ${String(err)}`)
      }
    }
    const flipScale = async () => {
      const next = independent ? 'adaptive' : 'independent'
      try {
        const { exitCode, stdout, stderr } = await $.process.run([ACCT(), 'scale', next], { timeoutMs: 15000 })
        if (exitCode !== 0) $.ui.toast((stderr || stdout).trim() || `acct scale ${next} exited with code ${exitCode}`)
        else await update($, barScale, () => (stdout.trim() === 'independent' ? 'independent' : 'adaptive'))
      } catch (err) {
        $.ui.toast(`Could not change the bar width: ${String(err)}`)
      }
    }
    // Dialogs take it from here (name, plan, sign-in); detached so the pane is not held while they wait.
    // The path goes in as an argument, not into the command text, so no character in it can break the command.
    const addSubscription = async () => {
      if (adding) return
      adding = true
      try {
        const script = 'f="$1"; [ -f "$f" ] || { echo "no such file: $f" >&2; exit 3; }; [ -x /usr/bin/python3 ] || { echo "/usr/bin/python3 is missing" >&2; exit 4; }; nohup /usr/bin/python3 "$f" >/dev/null 2>&1 &'
        const { exitCode, stdout, stderr } = await $.process.run(['/bin/sh', '-c', script, 'sh', ADD_PY()], { timeoutMs: 5000 })
        $.ui.toast(exitCode === 0 ? 'Follow the dialogs to add a subscription.' : (stderr || stdout).trim() || `Could not start adding a subscription (exit code ${exitCode})`)
      } catch (err) {
        $.ui.toast(`Could not start adding a subscription: ${String(err)}`)
      } finally {
        adding = false
      }
    }

    // One limit as a row: the window, a bar drawn to the plan's size and filled with what is left, the percent left
    // and when it resets; a thin mark stands where an even spend would be now (the share of the window still to go).
    // A window whose reset time has passed is over: its old percent says nothing about the new one.
    const isOver = (reset: number | null | undefined) => !!reset && reset <= now
    const resetText = (reset: number | null | undefined) => (isOver(reset) ? 'reset' : reset ? when(reset) : 'not started')
    // One layout cell is 0.75 of a character in the desktop's font and exactly one in a terminal.
    const cell = e.surface === 'terminal' ? 1 : 0.75
    // `resetCols`: the width of the reset column, the same for every row of a card, so all its bars start and end alike.
    const meter = (key: string, label: string, pct: number | null | undefined, reset: number | null | undefined,
      size: number, windowMs: number, resetCols: number, live: boolean) => {
      const over = isOver(reset)
      const left = 100 - Math.max(0, Math.min(100, Math.round(pct ?? 0)))
      const timeLeft = reset ? Math.max(0, Math.min(100, Math.round(((reset - now) / windowMs) * 100))) : 100
      const fill = live ? pace(left, timeLeft) : STALE_FILL
      const seg = (k: string, w: number, color: string) => w > 0 && <Box key={k} width={`${w}%`} height={1} backgroundColor={color} />
      // One row: the window, the percent left right next to it, then the bar over all the width that is left,
      // and the reset time at its own width, so no fixed columns eat the bar's room.
      return (
        <Box key={key} flexDirection="row" alignItems="center" gap="sm">
          <Box key={`label-${key}`} width={Math.ceil(7 * cell * 2) / 2}>
            <Text size="footnote" dimColor>{label}</Text>
          </Box>
          <Box key={`pct-${key}`} width={Math.ceil(4 * cell)} justifyContent="flex-end">
            <Text size="footnote" weight="semibold" tabular dimColor={!live}>{over ? '–' : `${left}%`}</Text>
          </Box>
          <Box flexGrow={1}>
            <Box key={`track-${key}`} flexDirection="row" height={1} width={`${size}%`} backgroundColor={TRACK}>
              {over
                ? []
                : left >= timeLeft
                ? [seg('a', timeLeft, fill), <Box key="m" width="2%" height={1} backgroundColor={MARK} />, seg('b', left - timeLeft, fill)]
                : [seg('a', left, fill), seg('b', timeLeft - left, TRACK), <Box key="m" width="2%" height={1} backgroundColor={MARK} />]}
            </Box>
          </Box>
          <Box key={`reset-${key}`} width={resetCols} justifyContent="flex-end">
            <Text size="caption" tabular dimColor>{resetText(reset)}</Text>
          </Box>
        </Box>
      )
    }

    const line = moveLine(await read($, status), shown, acct, nameOf)
    // A refused pick will not move by itself, so its card offers Use again instead of saying "next".
    const refused = line?.kind === 'refused'

    // One subscription as a card: its name, plan and note, "this chat" or a Use button, and its limits.
    // The subscription this chat runs on has an orange border; the one picked for it next, while the
    // chat has not moved yet, a blue one; the others a faint one.
    const card = (name: string, body: unknown) => {
      const mine = name === shown && !(refused && name !== acct)
      const color = name === acct ? 'claude' : mine ? 'suggestion' : undefined
      return (
        <Box key={`card-${name}`} flexDirection="column" gap="sm" paddingX={1} borderStyle="round"
          borderColor={color} borderDimColor={!color}>
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
            <Text weight="semibold">
              {nameOf(name)}
              {planOf(name) ? <Text weight="regular" size="footnote" dimColor>{`  ${planOf(name)}`}</Text> : ''}
              {noteOf[name] ? <Text weight="regular" size="footnote" dimColor>{`  ${noteOf[name]}`}</Text> : ''}
            </Text>
            {mine
              ? <Text size="footnote" dimColor>{name === acct ? 'this chat' : 'next'}</Text>
              : <Button key={`move-${name}`} label="Use" variant="secondary" onPress={moveHere(name)} />}
          </Box>
          {body}
        </Box>
      )
    }
    const choices = [...new Set([...Object.keys(names), acct, shown])].sort((a, b) => Number(b === 'default') - Number(a === 'default'))

    // The same card body for this chat's subscription and the others; `key` keeps this chat's meters under "mine".
    const numbers = (name: string, none: string) => {
      const p = probes[name]
      const key = name === acct ? 'mine' : name
      if (!p) return <Text size="footnote" dimColor>{none}</Text>
      const hasNumbers = p.five != null || p.seven != null
      if (p.error && !hasNumbers) return <Box key={`error-${name}`}><Text size="footnote" dimColor>{`Couldn't check: ${p.error}`}</Text></Box>
      if (!hasNumbers) return <Text size="footnote" dimColor>No usage numbers from this plan</Text>
      // After a failed check the entry keeps the last good numbers; `okAt` is when they were good.
      const stale = typeof p.at === 'number' && now - p.at > LIMITS_FRESH_MS
      const live = !p.error && !stale
      const fiveText = p.five != null ? resetText(p.fiveReset) : ''
      const sevenText = p.seven != null ? resetText(p.sevenReset) : ''
      // A layout cell is narrower than a character in the desktop's font, so the column takes `cell` of the longest text, not rounded. The reset time is in the smaller `caption` size.
      const resetCols = cell * Math.max(fiveText.length, sevenText.length)
      return (
        <Box flexDirection="column" gap="sm">
          {p.error && <Box key={`error-${name}`}><Text size="footnote" color="warning">{`Not live: couldn't check (${p.detail || p.error}). Numbers from ${typeof p.okAt === 'number' ? `${when(p.okAt)}, ${ago(now - p.okAt)}` : 'an earlier check'}`}</Text></Box>}
          {!p.error && stale && <Box key={`stale-${name}`}><Text size="footnote" color="warning">{`Not live, last checked ${when(p.at!)}, ${ago(now - p.at!)}`}</Text></Box>}
          {p.five != null && meter(`${key}-5`, '5 hours', p.five, p.fiveReset, barOf(name), WINDOW_MS.five, resetCols, live)}
          {p.seven != null && meter(`${key}-7`, 'Week', p.seven, p.sevenReset, barOf(name), WINDOW_MS.seven, resetCols, live)}
        </Box>
      )
    }
    const rest = Object.keys(names).filter(name => name !== acct)
    const hasRest = rest.length > 0 || acct !== 'default'

    return (
      <Box flexDirection="column" gap="lg">
        <Box flexDirection="column" gap="sm">
          <Text size="footnote" weight="semibold">
            <Text weight="regular" size="footnote" dimColor>{'This chat runs on  '}</Text>
            {nameOf(acct)}
          </Text>
          {line && <Box key={`state-${line.kind}`}><Text size="footnote" color="warning">{line.text}</Text></Box>}
          {Select && choices.length > 0 && (
            <Select
              key="account"
              value={shown}
              options={choices.map(k => ({ value: k, label: [nameOf(k), scale[k] != null ? `${scale[k]}x` : ''].filter(Boolean).join(' · ') }))}
              onSelect={value => { if (value !== shown) void moveHere(value)() }}
            />
          )}
        </Box>

        <Box flexDirection="column" gap="md">
          {card(acct, numbers(acct, 'Not checked yet.'))}
          {hasRest && <Text size="footnote" dimColor>Other subscriptions</Text>}
          {hasRest && rest.map(name => card(name, numbers(name, 'No fresh numbers yet')))}
        </Box>

        {rest.length === 0 && acct === 'default' && <Text size="footnote" dimColor>Checking…</Text>}
        {auto && (
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
            <Text size="footnote" dimColor>Auto-place new chats</Text>
            <Button key="auto-place" label={auto === 'on' ? 'On' : auto === 'off' ? 'Off' : 'unknown'} variant="secondary" onPress={flipAuto} />
          </Box>
        )}
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
          <Text size="footnote" dimColor>Bar width</Text>
          <Button key="bar-scale" label={independent ? 'Full' : 'Plan size'} variant="secondary" onPress={flipScale} />
        </Box>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap="sm">
          <Text size="footnote" dimColor>{checked > 0 ? `Checked at ${when(checked)}` : ''}</Text>
          <Button key="add-subscription" label="Add subscription" variant="secondary" onPress={addSubscription} />
        </Box>
      </Box>
    )
  })
}
