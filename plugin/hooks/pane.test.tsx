import { expect, mock, test } from 'claude-code/testing'

import { LIMITS_FRESH_MS, WATCH_EVERY_MS } from './register'

const PANE = {
  plugin: 'subscriptions', component: 'Pane', requestId: 'subscriptions',
  props: { title: 'Subscriptions', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

const now = Date.now()
// state/limits.json as the app's main process writes it: one entry per account, `at` = when it was checked.
const PROBES = {
  personal: { five: null, seven: 10, fiveReset: null, sevenReset: now + 3 * 864e5, status: 'allowed', at: now },
  side: { five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, status: 'allowed', at: now },
}
const ACCOUNTS = { accounts: { default: { proX: 6.25, label: 'Work' }, personal: { proX: 10, plan: 'Ultra', label: 'Personal' }, side: { proX: 5, label: 'Side project', note: 'used by the bot' } } }
const ENV: Record<string, string> = { CLAUDE_ACCOUNTS_APP: '/opt/ca/app', CLAUDE_ACCOUNTS_HOME: '/home/.claude-accounts' }

test('each subscription shows what is left and the dropdown moves the chat onto the picked one', async ($, on) => {
  const runs: string[][] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  const file = { ...PROBES, default: { five: 29, seven: 7, fiveReset: now + 36e5, sevenReset: now + 6 * 864e5, status: 'allowed', at: now } }
  on('fs.read', (_, e) => ({ value: e.path.endsWith('accounts.json') ? JSON.stringify(ACCOUNTS) : e.path.endsWith('state/limits.json') ? JSON.stringify(file) : undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: 'this session -> personal (Personal)', stderr: '' } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^71%$/ }))?.text).toMatch(/^71%$/)
  expect((await ui.find({ type: 'Text', text: /^90%$/ }))?.text).toMatch(/^90%$/)
  expect((await ui.find({ type: 'Text', text: /used by/ }))?.text).toMatch(/used by the bot/)
  expect(await ui.find({ type: 'Button', key: 'add-subscription' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /This chat runs on/ })).toBeTruthy()
  const header = async () => (await ui.find({ type: 'Text', text: /This chat runs on/ }))?.text
  expect(await header()).toMatch(/This chat runs on\s+Work\b/)
  expect(await header()).not.toMatch(/Personal/)
  expect(await ui.find({ type: 'Box', key: 'state-moving' })).toBeFalsy()
  expect((await ui.find({ type: 'Text', text: /Ultra · 10x/ }))?.text).toMatch(/Personal\s+Ultra · 10x/)
  const card = async (k: string) => (await ui.find({ type: 'Box', key: `card-${k}` }))?.props
  expect(await card('default')).toMatchObject({ borderStyle: 'round', borderColor: 'claude', borderDimColor: false })
  expect(await card('personal')).toMatchObject({ borderStyle: 'round', borderDimColor: true })
  expect((await card('personal'))?.borderColor).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'move-default' })).toBeFalsy()
  expect(await ui.find({ type: 'Button', key: 'move-personal' })).toMatchObject({ props: { label: 'Use' } })
  const picker = await ui.find({ type: 'Select', key: 'account' })
  expect(picker?.props).toMatchObject({ value: 'default', options: [{ value: 'default' }, { value: 'personal' }, { value: 'side' }] })
  const acctRuns = () => runs.filter(a => a[0] === '/opt/ca/app/acct' && a[1] !== 'auto')
  await ui.select({ key: 'account', value: 'default' })
  expect(acctRuns()).toEqual([])
  await ui.select({ key: 'account', value: 'personal' })
  expect(acctRuns()).toEqual([['/opt/ca/app/acct', 'personal']])
  expect((await ui.find({ type: 'Select', key: 'account' }))?.props).toMatchObject({ value: 'personal' })
  expect((await ui.find({ type: 'Box', key: 'state-moving' }))?.text).toMatch(/Personal/)
  expect(await header()).toMatch(/This chat runs on\s+Work\b/)
  expect(await header()).not.toMatch(/Personal/)
  expect(await card('personal')).toMatchObject({ borderColor: 'suggestion', borderDimColor: false })
  expect(await card('default')).toMatchObject({ borderColor: 'claude', borderDimColor: false })
  expect(await ui.find({ type: 'Button', key: 'move-default' })).toMatchObject({ props: { label: 'Use' } })
  await ui.select({ key: 'account', value: 'default' })
  expect(acctRuns()).toEqual([['/opt/ca/app/acct', 'personal'], ['/opt/ca/app/acct', 'default']])
  expect(await ui.find({ type: 'Box', key: 'state-moving' })).toBeFalsy()
  await ui.unmount()
})

test('a demo.json in the config folder replaces every name and number', async ($, on) => {
  const DEMO = {
    account: 'work',
    accounts: { work: { label: 'Work', proX: 5 }, personal: { label: 'Personal', proX: 10 } },
    mine: [{ kind: 'seven_day', percentUsed: 41, resetsInHours: 70 }],
    others: { personal: { label: 'Personal', five: null, seven: 22, sevenInHours: 101 } },
  }
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('demo.json') ? JSON.stringify(DEMO) : e.path.endsWith('limits.json') ? JSON.stringify({ ...PROBES, work: { five: null, seven: 99, fiveReset: null, sevenReset: now + 864e5, at: now } }) : JSON.stringify(ACCOUNTS) }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^59%$/ }))?.text).toMatch(/^59%$/)
  expect((await ui.find({ type: 'Text', text: /^78%$/ }))?.text).toMatch(/^78%$/)
  expect(await ui.find({ type: 'Text', text: /Side project/ })).toBeFalsy()
  await ui.unmount()
})

test('each bar is drawn to its plan size: twice the plan, twice the width, the biggest fills the track', async ($, on) => {
  const accounts = { accounts: { default: { proX: 10, label: 'Big' }, side: { proX: 5, label: 'Side' }, tiny: { proX: 0.1, label: 'Tiny' } } }
  const probes = {
    default: { five: null, seven: 7, fiveReset: null, sevenReset: now + 6 * 864e5, at: now },
    side: { five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, at: now },
    tiny: { five: 5, seven: 5, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, at: now },
  }
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('accounts.json') ? JSON.stringify(accounts) : e.path.endsWith('limits.json') ? JSON.stringify(probes) : undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const width = async (key: string) => (await ui.find({ type: 'Box', key }))?.props.width
  expect(await width('track-mine-7')).toBe('100%')
  expect(await width('track-side-7')).toBe('50%')
  expect(await width('track-side-5')).toBe('50%')
  expect(await width('track-tiny-7')).toBe('4%')
  await ui.unmount()
})

test('the pane shows what `acct auto` reports and the switch runs the opposite command', async ($, on) => {
  const runs: string[][] = []
  let state = 'on'
  let failNext = false
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('accounts.json') ? JSON.stringify(ACCOUNTS) : undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    if (failNext && e.argv[2]) return { value: { exitCode: 1, stdout: '', stderr: 'accounts.json is read-only' } }
    if (e.argv[2]) state = e.argv[2]
    return { value: { exitCode: 0, stdout: `${state}\n`, stderr: '' } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Auto-place new chats/ })).toBeTruthy()
  expect((await ui.find({ type: 'Button', key: 'auto-place' }))?.props).toMatchObject({ label: 'On' })
  await ui.press({ key: 'auto-place' })
  expect(runs.filter(a => a[2])).toEqual([['/opt/ca/app/acct', 'auto', 'off']])
  expect((await ui.find({ type: 'Button', key: 'auto-place' }))?.props).toMatchObject({ label: 'Off' })
  await ui.press({ key: 'auto-place' })
  expect(runs.filter(a => a[2]).at(-1)).toEqual(['/opt/ca/app/acct', 'auto', 'on'])
  expect((await ui.find({ type: 'Button', key: 'auto-place' }))?.props).toMatchObject({ label: 'On' })
  failNext = true
  await ui.press({ key: 'auto-place' })
  expect((await ui.find({ type: 'Button', key: 'auto-place' }))?.props).toMatchObject({ label: 'On' })
  await ui.unmount()
})

type Run = { exitCode: number; stdout: string; stderr: string }
type World = {
  env?: Record<string, string>
  accounts?: unknown
  // the content of state/limits.json: an object, a string (verbatim, e.g. broken JSON) or undefined (no file)
  limits?: unknown
  demo?: unknown
  // the content of state/overrides.json (session id -> account name), as `acct` writes it
  overrides?: unknown
  // the content of state/running/<sid>.json: an object, a string (verbatim, e.g. half written) or undefined (no file)
  running?: unknown
  // mount the pane with no session.start, as after a plugin reload
  noStart?: boolean
  surface?: 'desktop' | 'terminal'
  acct?: (argv: string[]) => Run | Promise<Run>
}
const OK = (stdout: string): Run => ({ exitCode: 0, stdout, stderr: '' })
const SEVEN = (seven: number, days = 3.5) => ({ five: null, seven, fiveReset: null, sevenReset: now + days * 864e5, at: now })

// Mounts the pane with scripted file and process answers; `w` is read on every call, so a test can change it between steps.
async function boot($: Parameters<Parameters<typeof test>[1]>[0], on: Parameters<Parameters<typeof test>[1]>[1], w: World) {
  const runs: string[][] = []
  const toasts: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: { ...ENV, ...w.env }[e.name] }))
  const read = (path: string) => {
    if (path.endsWith('demo.json')) return typeof w.demo === 'string' || w.demo === undefined ? w.demo : JSON.stringify(w.demo)
    if (path.endsWith('state/overrides.json')) return w.overrides === undefined ? undefined : JSON.stringify(w.overrides)
    if (path.endsWith('accounts.json')) return JSON.stringify(w.accounts ?? ACCOUNTS)
    if (path.endsWith(`state/running/${CHAT}.json`)) {
      statusReads++
      return typeof w.running === 'string' || w.running === undefined ? w.running : JSON.stringify(w.running)
    }
    if (path.endsWith('state/limits.json') && 'limits' in w) return typeof w.limits === 'string' || w.limits === undefined ? w.limits : JSON.stringify(w.limits)
    if (path.endsWith('state/limits.json')) return JSON.stringify(PROBES)
    return undefined
  }
  const logs: string[] = []
  let statusReads = 0
  on('fs.read', (_, e) => ({ value: read(e.path) }))
  on('ui.log', (_, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.toast', (_, e) => { toasts.push(e.text); return { value: undefined } })
  on('process.run', async (_, e) => {
    runs.push([...e.argv])
    return { value: w.acct ? await w.acct(e.argv) : OK('this session -> x') }
  })
  const clock = mock.clock(on)
  if (!w.noStart) await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: w.surface ?? 'desktop' })
  await clock.settle()
  return { ui, runs, toasts, clock, logs, reads: () => statusReads }
}

test('a plan is drawn in proportion, not floored; one below the minimum share is drawn at exactly the minimum', async ($, on) => {
  const accounts = { accounts: { default: { proX: 20, label: 'Big' }, one: { proX: 1, label: 'One' }, speck: { proX: 0.2, label: 'Speck' } } }
  const p = (_label: string) => ({ five: null, seven: 5, fiveReset: null, sevenReset: now + 3 * 864e5, at: now })
  const { ui } = await boot($, on, { accounts, limits: { default: SEVEN(7), one: p('One'), speck: p('Speck') } })
  const width = async (key: string) => (await ui.find({ type: 'Box', key }))?.props.width
  expect(await width('track-mine-7')).toBe('100%')
  expect(await width('track-one-7')).toBe('5%')
  expect(await width('track-speck-7')).toBe('4%')
  await ui.unmount()
})

test('a bar without a usable size is full width and never poisons the others', async ($, on) => {
  const accounts = { accounts: { default: { proX: 10, label: 'Big' }, none: { label: 'None' }, junk: { proX: 'big', label: 'Junk' }, zero: { proX: 0, label: 'Zero' } } }
  const p = (_label: string) => ({ five: null, seven: 5, fiveReset: null, sevenReset: now + 3 * 864e5, at: now })
  const { ui } = await boot($, on, { accounts, limits: { default: SEVEN(7), none: p('None'), junk: p('Junk'), zero: p('Zero') } })
  const width = async (key: string) => (await ui.find({ type: 'Box', key }))?.props.width
  expect(await width('track-mine-7')).toBe('100%')
  expect(await width('track-none-7')).toBe('100%')
  expect(await width('track-junk-7')).toBe('100%')
  expect(await width('track-zero-7')).toBe('100%')
  await ui.unmount()
})

test('the current account is drawn to its own plan size too', async ($, on) => {
  const accounts = (small: object) => ({ accounts: { default: { proX: 10, label: 'Big' }, side: { label: 'Side', ...small } } })
  const half = await boot($, on, { env: { CC_ACCOUNT: 'side' }, accounts: accounts({ proX: 5 }), limits: { side: SEVEN(7) } })
  expect((await half.ui.find({ type: 'Box', key: 'track-mine-7' }))?.props.width).toBe('50%')
  await half.ui.unmount()
})

test('the current account without a size gets the full width', async ($, on) => {
  const accounts = { accounts: { default: { proX: 10, label: 'Big' }, side: { label: 'Side' } } }
  const { ui } = await boot($, on, { env: { CC_ACCOUNT: 'side' }, accounts, limits: { side: SEVEN(7) } })
  expect((await ui.find({ type: 'Box', key: 'track-mine-7' }))?.props.width).toBe('100%')
  await ui.unmount()
})

// Half of the week is left, so an even spend leaves 50%; amber starts at 70% of that.
for (const [used, colour] of [[49, 'success'], [51, 'warning'], [64, 'warning'], [66, 'error']] as const) {
  test(`the fill colour at ${100 - used}% left of the week with half of it to go is ${colour}`, async ($, on) => {
    const { ui } = await boot($, on, { limits: { default: SEVEN(used) } })
    expect((await ui.find({ type: 'Box', key: 'a' }))?.props.backgroundColor).toBe(colour)
    await ui.unmount()
  })
}

const autoButton = async (ui: Awaited<ReturnType<typeof boot>>['ui']) => (await ui.find({ type: 'Button', key: 'auto-place' }))?.props

test('when `acct auto` cannot be read the row says unknown, has no On/Off, and pressing it reads again', async ($, on) => {
  let broken = true
  const { ui, runs } = await boot($, on, {
    acct: argv => (broken ? { exitCode: 1, stdout: 'on\n', stderr: 'no accounts.json' } : OK('off\n')),
  })
  expect(await ui.find({ type: 'Text', text: /Auto-place new chats/ })).toBeTruthy()
  expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
  await ui.press({ key: 'auto-place' })
  expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
  broken = false
  await ui.press({ key: 'auto-place' })
  expect(runs.filter(a => a[0] === '/opt/ca/app/acct' && a[1] === 'auto' && a[2])).toEqual([])
  expect(await autoButton(ui)).toMatchObject({ label: 'Off' })
  await ui.unmount()
})

test('after a press the switch shows what `acct auto` printed, not what was asked', async ($, on) => {
  // `acct auto off` is answered with `on`
  const { ui } = await boot($, on, { acct: () => OK('on\n') })
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await ui.press({ key: 'auto-place' })
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await ui.unmount()
})

test('a failed press toasts the error text and leaves the switch where it was', async ($, on) => {
  let fail = false
  const { ui, toasts } = await boot($, on, {
    acct: argv => (fail && argv[2] ? { exitCode: 1, stdout: '', stderr: 'accounts.json is read-only' } : OK('on\n')),
  })
  fail = true
  await ui.press({ key: 'auto-place' })
  expect(toasts).toEqual(['accounts.json is read-only'])
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await ui.unmount()
})

test('a failed press with no output at all still says which command failed and how', async ($, on) => {
  let fail = false
  const { ui, toasts } = await boot($, on, {
    acct: argv => (fail && argv[2] ? { exitCode: 3, stdout: '', stderr: '' } : OK('on\n')),
  })
  fail = true
  await ui.press({ key: 'auto-place' })
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toMatch(/auto off/)
  expect(toasts[0]).toMatch(/3/)
  await ui.unmount()
})

test('the dropdown always lists the current and the picked account, even when accounts.json does not name them', async ($, on) => {
  const w: World = { env: { CC_ACCOUNT: 'ghost' }, accounts: { accounts: { default: { label: 'Work' }, personal: { label: 'Personal' } } }, limits: {}, acct: () => OK('this session -> personal') }
  const { ui, clock } = await boot($, on, w)
  const values = async () => ((await ui.find({ type: 'Select', key: 'account' }))?.props.options as { value: string }[]).map(o => o.value).sort()
  expect(await values()).toEqual(['default', 'ghost', 'personal'])
  await ui.select({ key: 'account', value: 'personal' })
  await clock.advance(WATCH_EVERY_MS)
  w.accounts = { accounts: { default: { label: 'Work' } } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await values()).toEqual(['default', 'ghost', 'personal'])
  await ui.unmount()
})

test('a failed `acct <name>` toasts the error and leaves the pick where it was', async ($, on) => {
  const answers: Run[] = [
    { exitCode: 1, stdout: '', stderr: 'no such account' },
    { exitCode: 1, stdout: 'this session -> personal', stderr: 'boom' },
    OK('nothing to do'),
  ]
  const { ui, toasts } = await boot($, on, { acct: argv => (argv[1] === 'auto' ? OK('on\n') : answers.shift() ?? OK(''))  })
  for (let i = 0; i < 3; i++) {
    await ui.select({ key: 'account', value: 'personal' })
    expect((await ui.find({ type: 'Select', key: 'account' }))?.props).toMatchObject({ value: 'default' })
  }
  expect(toasts).toEqual(['no such account', 'boom', 'nothing to do'])
  expect(await ui.find({ type: 'Box', key: 'state-moving' })).toBeFalsy()
  await ui.unmount()
})

test('a chat on a non-default account lists the other subscriptions even before any probe came back', async ($, on) => {
  const { ui } = await boot($, on, { env: { CC_ACCOUNT: 'personal' }, limits: {} })
  expect(await ui.find({ type: 'Text', text: /Other subscriptions/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /No fresh numbers yet/ })).toBeTruthy()
  await ui.unmount()
})

test('a change of accounts.json made elsewhere is picked up by the watcher, including the auto-place state', async ($, on) => {
  let state = 'on'
  const w: World = { acct: () => OK(`${state}\n`) }
  const { ui, clock } = await boot($, on, w)
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await clock.advance(WATCH_EVERY_MS)
  state = 'off'
  w.accounts = { accounts: { default: { label: 'Work' } } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await autoButton(ui)).toMatchObject({ label: 'Off' })
  await ui.unmount()
})

const autoRuns = (runs: string[][]) => runs.filter(a => a[0] === '/opt/ca/app/acct' && a[1] === 'auto')

test('a slow read that answers after a press does not put the old state back', async ($, on) => {
  let state = 'on'
  let release: (r: Run) => void = () => {}
  let slow = false
  const w: World = {
    acct: argv => {
      if (argv[2]) { state = argv[2]; return OK(`${state}\n`) }
      if (slow) { slow = false; return new Promise<Run>(r => { release = r }) }
      return OK(`${state}\n`)
    },
  }
  const { ui, clock } = await boot($, on, w)
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await clock.advance(WATCH_EVERY_MS)
  slow = true
  w.accounts = { accounts: { default: { label: 'Work' } } }
  void clock.advance(WATCH_EVERY_MS)
  await new Promise(r => setTimeout(r, 50))
  await ui.press({ key: 'auto-place' })
  expect(await autoButton(ui)).toMatchObject({ label: 'Off' })
  release(OK('on\n'))
  await new Promise(r => setTimeout(r, 50))
  expect(await autoButton(ui)).toMatchObject({ label: 'Off' })
  await ui.unmount()
})

for (const [name, out] of [['empty', ''], ['whitespace', ' \n'], ['garbage', 'maybe\n'], ['a near miss', 'ON']] as const) {
  test(`${name} output from \`acct auto\` with exit code 0 is an unknown state on read, and pressing it only reads again`, async ($, on) => {
    let bad = true
    const { ui, runs } = await boot($, on, { acct: () => OK(bad ? out : 'off\n') })
    expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
    bad = false
    await ui.press({ key: 'auto-place' })
    expect(autoRuns(runs).filter(a => a[2])).toEqual([])
    expect(await autoButton(ui)).toMatchObject({ label: 'Off' })
    await ui.unmount()
  })

  test(`${name} output from a press with exit code 0 is an unknown state, not the requested value`, async ($, on) => {
    let bad = false
    const { ui } = await boot($, on, { acct: argv => (bad && argv[2] ? OK(out) : OK('on\n')) })
    expect(await autoButton(ui)).toMatchObject({ label: 'On' })
    bad = true
    await ui.press({ key: 'auto-place' })
    expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
    await ui.unmount()
  })
}

test('pressing unknown when the read fails again toasts that the state could not be read, with stderr', async ($, on) => {
  const { ui, toasts } = await boot($, on, { acct: () => ({ exitCode: 1, stdout: '', stderr: 'no accounts.json' }) })
  expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
  expect(toasts).toEqual([])
  await ui.press({ key: 'auto-place' })
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toMatch(/could not be read|Could not read/i)
  expect(toasts[0]).toMatch(/no accounts\.json/)
  expect(await autoButton(ui)).toMatchObject({ label: 'unknown' })
  await ui.unmount()
})

test('a retry that works toasts nothing', async ($, on) => {
  let broken = true
  const { ui, toasts } = await boot($, on, { acct: () => (broken ? { exitCode: 1, stdout: '', stderr: 'x' } : OK('on\n')) })
  broken = false
  await ui.press({ key: 'auto-place' })
  expect(toasts).toEqual([])
  expect(await autoButton(ui)).toMatchObject({ label: 'On' })
  await ui.unmount()
})

for (const [mode, expected] of [['independent', '100%'], ['adaptive', '50%'], ['nonsense', '50%']] as const) {
  test(`barScale "${mode}" draws the smaller plan's bar ${expected} wide`, async ($, on) => {
    const accounts = { barScale: mode, accounts: { default: { proX: 10, label: 'Big' }, side: { proX: 5, label: 'Side' } } }
    const limits = { side: { five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, at: now } }
    const { ui } = await boot($, on, { accounts, limits })
    expect((await ui.find({ type: 'Box', key: 'track-side-7' }))?.props.width).toBe(expected)
    await ui.unmount()
  })
}

test('the Bar width button flips between plan size and full width through acct scale, and shows a failure', async ($, on) => {
  const accounts = { accounts: { default: { proX: 10, label: 'Big' }, side: { proX: 5, label: 'Side' } } }
  const limits = { side: { five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, at: now } }
  let fail = false
  const { ui, runs, toasts } = await boot($, on, {
    accounts, limits,
    acct: async argv => (fail ? { exitCode: 1, stdout: '', stderr: 'cannot write accounts.json' } : OK(argv[2] ?? '')),
  })
  const width = async () => (await ui.find({ type: 'Box', key: 'track-side-7' }))?.props.width
  const button = async () => (await ui.find({ type: 'Button', key: 'bar-scale' }))?.props
  expect(await ui.find({ type: 'Text', text: /Bar width/ })).toBeTruthy()
  expect(await button()).toMatchObject({ label: 'Plan size' })
  expect(await width()).toBe('50%')
  await ui.press({ key: 'bar-scale' })
  expect(runs.filter(a => a[1] === 'scale')).toEqual([['/opt/ca/app/acct', 'scale', 'independent']])
  expect(await button()).toMatchObject({ label: 'Full' })
  expect(await width()).toBe('100%')
  await ui.press({ key: 'bar-scale' })
  expect(runs.filter(a => a[1] === 'scale').pop()).toEqual(['/opt/ca/app/acct', 'scale', 'adaptive'])
  expect(await width()).toBe('50%')
  fail = true
  await ui.press({ key: 'bar-scale' })
  expect(toasts).toEqual(['cannot write accounts.json'])
  expect(await button()).toMatchObject({ label: 'Plan size' })
  expect(await width()).toBe('50%')
  await ui.unmount()
})

test('the dropdown stands alone, without a "Switch to" label', async ($, on) => {
  const { ui } = await boot($, on, {})
  expect(await ui.find({ type: 'Select', key: 'account' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Switch to$/ })).toBeFalsy()
  await ui.unmount()
})

// ---- one shared source: state/limits.json, read by every chat ----

const SIDE = { five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now + 5 * 864e5, at: now }
const WORK = { five: 29, seven: 7, fiveReset: now + 36e5, sevenReset: now + 6 * 864e5, at: now }
const FILE = { default: WORK, personal: PROBES.personal, side: SIDE }
const hasText = async (ui: Awaited<ReturnType<typeof boot>>['ui'], text: string) => !!(await ui.find({ type: 'Text', text: new RegExp(`^${text}$`) }))
const left = (used: number) => `${100 - used}%`

for (const chat of ['default', 'side'] as const) {
  test(`a chat on "${chat}" draws every subscription, its own included, from the file`, async ($, on) => {
    const { ui } = await boot($, on, { env: { CC_ACCOUNT: chat }, limits: FILE })
    // 5-hour and weekly numbers of work, side and personal as the file has them; they are distinct, so each must come from its own entry
    for (const text of [left(WORK.five), left(WORK.seven), left(SIDE.five), left(SIDE.seven), left(PROBES.personal.seven)]) {
      expect(await hasText(ui, text)).toBe(true)
    }
    await ui.unmount()
  })
}

test('what this chat itself last measured does not reach the bars', async ($, on) => {
  on('session.usage', () => ({ value: { rateLimits: [{ kind: 'five_hour', percentUsed: 99, resetsAt: new Date(now + 36e5).toISOString() }, { kind: 'seven_day', percentUsed: 98, resetsAt: new Date(now + 864e5).toISOString() }] } }))
  const { ui } = await boot($, on, { limits: FILE })
  expect(await hasText(ui, left(WORK.five))).toBe(true)
  expect(await hasText(ui, left(99))).toBe(false)
  expect(await hasText(ui, left(98))).toBe(false)
  await ui.unmount()
})

test('a chat never probes the limits itself: no process is run to get the numbers', async ($, on) => {
  const w: World = { limits: FILE }
  const { ui, runs, clock } = await boot($, on, w)
  await clock.advance(11 * 60 * 1000)
  expect(runs.filter(a => a[0] === '/usr/bin/python3' || a.some(x => x.endsWith('limits.py')))).toEqual([])
  await ui.unmount()
})

test('a file the app rewrote is picked up on the next tick, and not before', async ($, on) => {
  const w: World = { limits: { ...FILE } }
  const { ui, clock } = await boot($, on, w)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  w.limits = { ...FILE, side: { ...SIDE, seven: 60, at: now + 1000 } }
  expect(await hasText(ui, left(60))).toBe(false)
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(60))).toBe(true)
  expect(await hasText(ui, left(SIDE.seven))).toBe(false)
  await ui.unmount()
})

test('a new subscription whose numbers the app has written shows up on the next tick', async ($, on) => {
  const w: World = { limits: { default: WORK } }
  const { ui, clock } = await boot($, on, w)
  expect(await hasText(ui, left(SIDE.seven))).toBe(false)
  w.accounts = ACCOUNTS
  w.limits = FILE
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  await ui.unmount()
})

for (const [what, limits] of [['missing', undefined], ['not JSON', '{"default": {"five": 1'], ['not an object', '[1, 2]']] as const) {
  test(`a limits file that is ${what} leaves the pane without numbers, with no times and a reason in the debug log`, async ($, on) => {
    const { ui, logs } = await boot($, on, { limits })
    expect(await ui.find({ type: 'Box', key: 'track-mine-7' })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /Checked at/ })).toBeFalsy()
    expect(logs.some(l => l.includes('limits.json'))).toBe(true)
    await ui.unmount()
  })
}

test('a file that is torn once keeps the last good numbers and is read again on the next tick', async ($, on) => {
  const w: World = { limits: FILE }
  const { ui, clock } = await boot($, on, w)
  w.limits = '{"default": {"five": 1'
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(WORK.seven))).toBe(true)
  w.limits = { ...FILE, default: { ...WORK, seven: 50, at: now + 1000 } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(50))).toBe(true)
  await ui.unmount()
})

test('an account the file could not check shows its error, an account with no numbers shows no invented bar', async ($, on) => {
  const limits = { default: WORK, side: { error: 'org_disabled', at: now }, personal: { unknown: true, status: 'allowed', at: now } }
  const { ui } = await boot($, on, { limits })
  expect(await ui.find({ key: 'error-side' })).toBeTruthy()
  expect(await ui.find({ key: 'error-default' })).toBeFalsy()
  expect(await ui.find({ type: 'Box', key: 'track-personal-7' })).toBeFalsy()
  expect(await ui.find({ type: 'Box', key: 'track-side-7' })).toBeFalsy()
  await ui.unmount()
})

test('the checked time is the newest `at` in the file', async ($, on) => {
  const old = new Date(now - 3 * 36e5), fresh = new Date(now - 36e5)
  const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const { ui } = await boot($, on, { limits: { default: { ...WORK, at: old.getTime() }, side: { ...SIDE, at: fresh.getTime() } } })
  const text = (await ui.find({ type: 'Text', text: /Checked at/ }))?.text ?? ''
  expect(text).toContain(hm(fresh))
  expect(text).not.toContain(hm(old))
  await ui.unmount()
})

test('an account that is in the file but no longer in accounts.json is not drawn', async ($, on) => {
  const { ui } = await boot($, on, { limits: { ...FILE, removed: { ...SIDE, seven: 71 } } })
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  expect(await hasText(ui, left(71))).toBe(false)
  await ui.unmount()
})

test('every account in accounts.json has a card, also one the file has no numbers for yet', async ($, on) => {
  const { ui } = await boot($, on, { limits: { default: WORK } })
  expect(await ui.find({ type: 'Box', key: 'card-personal' })).toBeTruthy()
  expect(await ui.find({ type: 'Box', key: 'card-side' })).toBeTruthy()
  expect(await ui.find({ type: 'Box', key: 'track-side-7' })).toBeFalsy()
  await ui.unmount()
})

test('a subscription added to accounts.json gets its card, name and plan-size bar on the next tick', async ($, on) => {
  const w: World = { accounts: { accounts: { default: { proX: 10, label: 'Work' } } }, limits: { default: WORK, extra: SIDE } }
  const { ui, clock } = await boot($, on, w)
  expect(await ui.find({ type: 'Box', key: 'card-extra' })).toBeFalsy()
  await clock.advance(WATCH_EVERY_MS) // the first tick only remembers accounts.json
  w.accounts = { accounts: { default: { proX: 10, label: 'Work' }, extra: { proX: 5, label: 'Extra sub' } } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await ui.find({ type: 'Box', key: 'card-extra' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Extra sub/ })).toBeTruthy()
  expect((await ui.find({ type: 'Box', key: 'track-extra-7' }))?.props.width).toBe('50%')
  await ui.unmount()
})

test('/limits reads the file again at once', async ($, on) => {
  const w: World = { limits: FILE }
  const { ui } = await boot($, on, w)
  w.limits = { ...FILE, side: { ...SIDE, seven: 60, at: now + 1000 } }
  await $.command.run({ command: 'limits', args: '' })
  await new Promise(r => setTimeout(r, 50))
  expect(await hasText(ui, left(60))).toBe(true)
  await ui.unmount()
})

for (const [what, age, stale] of [['just inside', LIMITS_FRESH_MS - 60_000, false], ['just past', LIMITS_FRESH_MS + 60_000, true]] as const) {
  test(`numbers checked ${what} the freshness limit are ${stale ? 'marked as not live' : 'drawn as live'}, and the numbers stay`, async ($, on) => {
    const { ui } = await boot($, on, { limits: { default: WORK, side: { ...SIDE, at: Date.now() - age } } })
    expect(!!(await ui.find({ key: 'stale-side' }))).toBe(stale)
    expect(await ui.find({ key: 'stale-default' })).toBeFalsy()
    expect(await hasText(ui, left(SIDE.seven))).toBe(true)
    await ui.unmount()
  })
}

test('when demo.json goes away the file is shown again even though its text did not change', async ($, on) => {
  const demo = { account: 'default', accounts: { default: { label: 'Work' }, side: { label: 'Side' } }, mine: [], others: { side: { label: 'Side', five: null, seven: 22, sevenInHours: 100 } } }
  const w: World = { limits: FILE }
  const { ui, clock } = await boot($, on, w)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  await clock.advance(WATCH_EVERY_MS) // the first tick only remembers accounts.json
  w.demo = demo
  w.accounts = { accounts: { default: { label: 'Work' }, side: { label: 'Side' } } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(22))).toBe(true)
  expect(await hasText(ui, left(SIDE.seven))).toBe(false)
  w.demo = undefined
  w.accounts = { accounts: { default: { label: 'Work' }, side: { label: 'Side' }, other: {} } }
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  expect(await hasText(ui, left(22))).toBe(false)
  await ui.unmount()
})

for (const [what, panes, reopens] of [
  ['open but undrawn', [{ id: 'subscriptions', title: 'Subscriptions', isShown: false, isFocused: false, isPlaced: false }], true],
  ['already drawn', [{ id: 'subscriptions', title: 'Subscriptions', isShown: true, isFocused: false, isPlaced: true }], false],
  ['closed by hand', [], false],
] as const) {
  test(`a prompt the person sends while the pane is ${what} ${reopens ? 'opens it again' : 'leaves it alone'}`, async ($, on) => {
    const opens: string[] = []
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.open', (_, e) => { opens.push(e.id); return { value: { isPlaced: false, reason: 'below 144 columns' } } })
    on('ui.panes', () => ({ value: panes }))
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('env.get', (_, e) => ({ value: ENV[e.name] }))
    on('fs.read', () => ({ value: undefined }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: 'off', stderr: '' } }))
    on('prompt.submit', (_, e) => ({ text: e.text }))
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await new Promise(r => setTimeout(r, 50))
    opens.length = 0
    await $.prompt.submit({ text: 'hello' })
    await new Promise(r => setTimeout(r, 50))
    expect(opens).toEqual(reopens ? ['subscriptions'] : [])
  })
}

// ---- what the pane shows follows the chat's real state ----

const SID = { CLAUDE_CODE_HOST_SESSION_ID: 'sid1' }
const select = async (ui: Awaited<ReturnType<typeof boot>>['ui']) => (await ui.find({ type: 'Select', key: 'account' }))?.props
const acctArgs = (runs: string[][]) => runs.filter(a => a[0] === '/opt/ca/app/acct' && a[1] !== 'auto' || a[1] === 'auto' && a[2])

test('/acct passes each word as its own argument, quoted words stay together', async ($, on) => {
  const { ui, runs } = await boot($, on, { acct: () => OK('off\n') })
  const before = runs.length
  await $.command.run({ command: 'acct', args: 'auto off' })
  await $.command.run({ command: 'acct', args: '  scale   independent ' })
  await $.command.run({ command: 'acct', args: '"two words"' })
  await $.command.run({ command: 'acct', args: '' })
  expect(runs.slice(before)).toEqual([
    ['/opt/ca/app/acct', 'auto', 'off'],
    ['/opt/ca/app/acct', 'scale', 'independent'],
    ['/opt/ca/app/acct', 'two words'],
    ['/opt/ca/app/acct'],
  ])
  await ui.unmount()
})

test('/acct that fails to run answers instead of throwing', async ($, on) => {
  let boom = false
  const { ui } = await boot($, on, { acct: () => { if (boom) throw new Error('timed out'); return OK('on\n') } })
  boom = true
  const answer = await $.command.run({ command: 'acct', args: 'personal' })
  expect(JSON.stringify(answer).length).toBeGreaterThan(2)
  expect(await select(ui)).toMatchObject({ value: 'default' })
  await ui.unmount()
})

test('after `/acct <name>` the pane and the dropdown show the subscription the chat is moving to', async ($, on) => {
  const { ui } = await boot($, on, { acct: argv => OK(argv[1] === 'personal' ? 'this session -> personal (Personal); it restarts' : 'on\n') })
  expect(await select(ui)).toMatchObject({ value: 'default' })
  await $.command.run({ command: 'acct', args: 'personal' })
  expect(await select(ui)).toMatchObject({ value: 'personal' })
  expect(await ui.find({ type: 'Box', key: 'state-moving' })).toBeTruthy()
  await ui.unmount()
})

test('`/acct <name>` that fails leaves the pick where it was', async ($, on) => {
  const { ui } = await boot($, on, { acct: () => ({ exitCode: 1, stdout: '', stderr: 'unknown account nope' }) })
  await $.command.run({ command: 'acct', args: 'nope' })
  expect(await select(ui)).toMatchObject({ value: 'default' })
  await ui.unmount()
})

test('a move made from outside (acct run in a terminal) shows up on the next tick, for this chat only', async ($, on) => {
  const w: World = { env: SID }
  const { ui, clock } = await boot($, on, w)
  expect(await select(ui)).toMatchObject({ value: 'default' })
  w.overrides = { other: 'side' }
  await clock.advance(WATCH_EVERY_MS)
  expect(await select(ui)).toMatchObject({ value: 'default' })
  w.overrides = { other: 'side', sid1: 'personal' }
  await clock.advance(WATCH_EVERY_MS)
  expect(await select(ui)).toMatchObject({ value: 'personal' })
  expect(await ui.find({ type: 'Button', key: 'move-default' })).toBeTruthy()
  await ui.unmount()
})

test('a pick made in the dropdown is not undone by the tick while overrides.json still has the old entry', async ($, on) => {
  const w: World = { env: SID, overrides: { sid1: 'default' }, acct: () => OK('this session -> personal (Personal)') }
  const { ui, clock } = await boot($, on, w)
  await ui.select({ key: 'account', value: 'personal' })
  await clock.advance(WATCH_EVERY_MS)
  expect(await select(ui)).toMatchObject({ value: 'personal' })
  await ui.unmount()
})

// ---- numbers that are not live ----

test('a failed check that kept the last good numbers shows them with the error, not as live', async ($, on) => {
  const limits = { default: WORK, side: { ...SIDE, error: 'AbortError', at: now, okAt: now - 3 * 36e5 }, personal: { error: 'org_disabled', at: now } }
  const { ui } = await boot($, on, { limits })
  expect(await hasText(ui, left(SIDE.five))).toBe(true)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  expect(await ui.find({ key: 'error-side' })).toBeTruthy()
  expect(await ui.find({ key: 'stale-side' })).toBeFalsy()
  expect(await ui.find({ key: 'error-personal' })).toBeTruthy()
  expect(await ui.find({ type: 'Box', key: 'track-personal-7' })).toBeFalsy()
  expect(await ui.find({ key: 'error-default' })).toBeFalsy()
  await ui.unmount()
})

test('a failed check with numbers but no okAt still marks them as not live', async ($, on) => {
  const { ui } = await boot($, on, { limits: { default: WORK, side: { ...SIDE, error: 'TypeError' } } })
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  expect(await ui.find({ key: 'error-side' })).toBeTruthy()
  await ui.unmount()
})

test('a window whose reset has passed does not show its old percent; the other window and the rest stay', async ($, on) => {
  const side = { ...SIDE, five: 17, seven: 33, fiveReset: now + 2 * 36e5, sevenReset: now - 60_000 }
  const { ui } = await boot($, on, { limits: { default: WORK, side } })
  expect(await hasText(ui, left(33))).toBe(false)
  expect(await hasText(ui, left(17))).toBe(true)
  expect(await hasText(ui, left(WORK.seven))).toBe(true)
  await ui.unmount()
})

// These two let real time pass: the render reads the real clock, so the numbers are set to turn old (or reset) a moment after the pane is drawn.
test('numbers that grow old while the pane stays open are marked as not live without the file changing', async ($, on) => {
  const t = Date.now()
  const turnsOld = t - LIMITS_FRESH_MS + 400
  const { ui, clock } = await boot($, on, { limits: { default: { ...WORK, at: t }, side: { ...SIDE, at: turnsOld } } })
  expect(await ui.find({ key: 'stale-side' })).toBeFalsy()
  await new Promise(r => setTimeout(r, 700))
  await clock.advance(WATCH_EVERY_MS)
  expect(await ui.find({ key: 'stale-side' })).toBeTruthy()
  await ui.unmount()
})

test('a window that resets while the pane stays open stops showing its old percent', async ($, on) => {
  const side = { ...SIDE, seven: 33, sevenReset: Date.now() + 400, at: Date.now() }
  const { ui, clock } = await boot($, on, { limits: { default: WORK, side } })
  expect(await hasText(ui, left(33))).toBe(true)
  await new Promise(r => setTimeout(r, 700))
  await clock.advance(WATCH_EVERY_MS)
  expect(await hasText(ui, left(33))).toBe(false)
  await ui.unmount()
})

// ---- failures are surfaced, not swallowed ----

test('a demo.json that is not valid JSON is reported in the log and the real numbers are shown', async ($, on) => {
  const { ui, logs } = await boot($, on, { limits: FILE, demo: '{"account": ' })
  expect(logs.some(l => l.includes('demo.json'))).toBe(true)
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  await ui.unmount()
})

test('adding a subscription twice in a row (double click) starts it once; a failed start toasts and can be retried', async ($, on) => {
  let release: (r: Run) => void = () => {}
  let failing = false
  const { ui, runs, toasts } = await boot($, on, {
    acct: argv => {
      if (argv[0] !== '/bin/sh') return OK('on\n')
      if (failing) return { exitCode: 3, stdout: '', stderr: 'no such file: add_subscription.py' }
      return new Promise<Run>(r => { release = r })
    },
  })
  const adds = () => runs.filter(a => a[0] === '/bin/sh')
  const first = ui.press({ key: 'add-subscription' })
  const second = ui.press({ key: 'add-subscription' })
  await new Promise(r => setTimeout(r, 20))
  release(OK(''))
  await Promise.all([first, second])
  expect(adds()).toHaveLength(1)
  expect(toasts).toHaveLength(1)
  failing = true
  await ui.press({ key: 'add-subscription' })
  expect(adds()).toHaveLength(2)
  expect(toasts.at(-1)).toMatch(/add_subscription\.py/)
  await ui.unmount()
})

test('the script path reaches the shell as an argument, so a quote in it cannot break the command', async ($, on) => {
  const { ui, runs } = await boot($, on, { env: { CLAUDE_ACCOUNTS_APP: "/opt/it's/app" } })
  await ui.press({ key: 'add-subscription' })
  const run = runs.find(a => a[0] === '/bin/sh')
  expect(run?.at(-1)).toBe("/opt/it's/app/add_subscription.py")
  expect(run?.[2]).not.toContain("it's")
  await ui.unmount()
})

test('the prompt still goes through, with no unhandled rejection, when the pane cannot be opened', async ($, on) => {
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => { throw new Error('held by another plugin') })
  on('ui.panes', () => ({ value: [{ id: 'subscriptions', title: 'Subscriptions', isShown: false, isFocused: false, isPlaced: false }] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('fs.read', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'off', stderr: '' } }))
  const seen: string[] = []
  on('prompt.submit', (_, e) => { seen.push(e.text); return { text: e.text } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await new Promise(r => setTimeout(r, 50))
  await $.prompt.submit({ text: 'hello' })
  await new Promise(r => setTimeout(r, 50))
  expect(seen).toEqual(['hello'])
})

// ---- after a plugin reload, and on a terminal ----

test('a pane that is drawn with no session.start (plugin reloaded) still loads and shows the numbers', async ($, on) => {
  const { ui } = await boot($, on, { noStart: true, limits: FILE })
  expect(await hasText(ui, left(SIDE.seven))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /does not run in Claude Accounts/ })).toBeFalsy()
  await ui.unmount()
})

test('on a terminal, where a cell is one character, every label, percent and reset time gets a column at least as wide as its text', async ($, on) => {
  const { ui } = await boot($, on, { surface: 'terminal', limits: { default: SEVEN(7) } })
  const width = async (key: string) => (await ui.find({ type: 'Box', key }))?.props.width as number
  const reset = (await ui.find({ type: 'Text', text: /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/ }))?.text ?? ''
  expect(reset.length).toBeGreaterThan(0)
  expect(await width('label-mine-7')).toBeGreaterThanOrEqual('Week'.length)
  expect(await width('pct-mine-7')).toBeGreaterThanOrEqual('93%'.length)
  expect(await width('reset-mine-7')).toBeGreaterThanOrEqual(reset.length)
  await ui.unmount()
})

// ---- the status file: what the chat really runs on, and why it does not move ----

const CHAT = 'local_0123abcd-4567'
const IN_CHAT = { CLAUDE_CODE_HOST_SESSION_ID: CHAT }
const status = (account: string, wanted: string, phase: string, code = '', detail = '') => ({ account, wanted, phase, code, detail, at: Date.now() })
type Ui = Awaited<ReturnType<typeof boot>>['ui']
const runsOn = async (ui: Ui) => (await ui.find({ type: 'Text', text: /This chat runs on/ }))?.text ?? ''
// The line under "This chat runs on", by the state it reports; undefined when there is none.
const line = async (ui: Ui, state: 'moving' | 'waiting' | 'refused') => (await ui.find({ type: 'Box', key: `state-${state}` }))?.text
const anyLine = async (ui: Ui) => (await line(ui, 'moving')) ?? (await line(ui, 'waiting')) ?? (await line(ui, 'refused'))
const cardOf = async (ui: Ui, k: string) => (await ui.find({ type: 'Box', key: `card-${k}` }))?.props

for (const noStart of [false, true]) {
  // Catches: the pane trusting CC_ACCOUNT, which is stale after a move (and after a plugin reload).
  test(`the status file wins over a stale CC_ACCOUNT${noStart ? ' after a plugin reload' : ''}`, async ($, on) => {
    const { ui } = await boot($, on, { noStart, env: { ...IN_CHAT, CC_ACCOUNT: 'personal' }, running: status('side', 'side', 'on') })
    expect(await runsOn(ui)).toMatch(/Side project/)
    expect(await select(ui)).toMatchObject({ value: 'side' })
    expect(await cardOf(ui, 'side')).toMatchObject({ borderColor: 'claude' })
    expect(await anyLine(ui)).toBeUndefined()
    await ui.unmount()
  })
}

// Catches: a press that is never followed up, so a move that waited keeps looking unmoved until another press.
test('a move that waits shows why, and later shows the new account without a press', async ($, on) => {
  const w: World = { env: IN_CHAT, running: status('default', 'default', 'on') }
  w.acct = argv => {
    if (argv[1] === 'personal') w.running = status('default', 'personal', 'waiting', 'busy')
    return OK('this session -> personal (Personal); waiting')
  }
  const { ui, clock } = await boot($, on, w)
  await ui.select({ key: 'account', value: 'personal' })
  await clock.settle()
  expect(await line(ui, 'waiting')).toMatch(/Personal/)
  expect(await runsOn(ui)).toMatch(/Work/)
  expect(await cardOf(ui, 'personal')).toMatchObject({ borderColor: 'suggestion' })
  w.running = status('personal', 'personal', 'on')
  await clock.advance(1000)
  expect(await runsOn(ui)).toMatch(/Personal/)
  expect(await anyLine(ui)).toBeUndefined()
  await ui.unmount()
})

// Catches: a refused move drawn as if it were still on its way ("next", a blue card, a moving line).
test('a refused move does not look pending: it says why and the picked card offers Use again', async ($, on) => {
  const { ui } = await boot($, on, { env: IN_CHAT, running: status('default', 'personal', 'refused', 'login', 'HTTP-401-MARK') })
  const why = await line(ui, 'refused')
  expect(why).toMatch(/Personal/)
  expect(why).toContain('HTTP-401-MARK')
  expect(await line(ui, 'moving')).toBeUndefined()
  expect(await line(ui, 'waiting')).toBeUndefined()
  expect((await cardOf(ui, 'personal'))?.borderColor).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'move-personal' })).toBeTruthy()
  await ui.unmount()
})

// Catches: two reasons worded the same, or a code the pane does not know shown as nothing or without its detail.
test('each reason has its own words, and an unknown one still shows its detail', async ($, on) => {
  const codes = ['busy', 'login', 'no-token', 'no-answer', 'no-process', 'phone-link', 'error', 'code-from-a-later-app']
  const w: World = { env: IN_CHAT, running: status('default', 'personal', 'waiting', codes[0]) }
  const { ui, clock } = await boot($, on, w)
  for (const phase of ['waiting', 'refused'] as const) {
    const said: string[] = []
    for (const code of codes) {
      w.running = status('default', 'personal', phase, code, 'DETAIL-MARK')
      await clock.advance(WATCH_EVERY_MS)
      said.push((await line(ui, phase)) ?? '')
    }
    expect(said.filter(Boolean)).toHaveLength(codes.length)
    expect(new Set(said).size).toBe(codes.length)
    expect(said.at(-1)).toContain('DETAIL-MARK')
  }
  await ui.unmount()
})

// Catches: a pick the app has not written about yet shown with the previous move's answer.
test('a pick newer than the status file is shown as moving, not with the old answer', async ($, on) => {
  const { ui } = await boot($, on, { env: IN_CHAT, running: status('default', 'side', 'refused', 'login'), overrides: { [CHAT]: 'personal' } })
  expect(await line(ui, 'moving')).toMatch(/Personal/)
  expect(await line(ui, 'refused')).toBeUndefined()
  await ui.unmount()
})

// Catches: a half-written file blanking the pane or throwing away what was known.
test('a broken status file keeps what the pane last knew', async ($, on) => {
  const w: World = { env: IN_CHAT, running: status('side', 'side', 'on') }
  const { ui, clock } = await boot($, on, w)
  w.running = '{"account": "perso'
  await clock.advance(WATCH_EVERY_MS)
  expect(await runsOn(ui)).toMatch(/Side project/)
  await ui.unmount()
})

// Catches: a broken file on the first read leaving the pane blank or on the wrong account.
test('a status file that was never readable leaves CC_ACCOUNT in charge', async ($, on) => {
  const { ui } = await boot($, on, { env: { ...IN_CHAT, CC_ACCOUNT: 'side' }, running: '[1' })
  expect(await runsOn(ui)).toMatch(/Side project/)
  expect(await hasText(ui, left(PROBES.side.seven))).toBe(true)
  await ui.unmount()
})

// Catches: the answer to the first press arriving late and undoing the second.
test('two quick presses end on the last one', async ($, on) => {
  const answers: Record<string, (r: Run) => void> = {}
  const w: World = { env: IN_CHAT, running: status('default', 'default', 'on') }
  w.acct = argv => (argv[1] === 'auto' ? OK('on\n') : new Promise<Run>(r => { answers[argv[1]!] = r }))
  const { ui, clock, toasts } = await boot($, on, w)
  await ui.select({ key: 'account', value: 'personal' })
  await clock.settle()
  await ui.select({ key: 'account', value: 'side' })
  await clock.settle()
  w.running = status('default', 'personal', 'moving')
  await clock.advance(300)
  expect(await select(ui)).toMatchObject({ value: 'side' })
  w.running = status('side', 'side', 'on')
  answers['side']!(OK('this session -> side (Side project); it runs on it now'))
  await clock.settle()
  answers['personal']!(OK('this session -> personal (Personal); it runs on it now'))
  await clock.settle()
  expect(await select(ui)).toMatchObject({ value: 'side' })
  expect(await runsOn(ui)).toMatch(/Side project/)
  expect(toasts).toHaveLength(1)
  await ui.unmount()
})

// Catches: a loop per press, or a loop that reads the file for ever.
test('after presses the file is followed by one loop, and the loop ends after a minute', async ($, on) => {
  const w: World = { env: IN_CHAT, running: status('default', 'default', 'on') }
  w.acct = argv => {
    if (argv[1] !== 'auto') w.running = status('default', argv[1]!, 'waiting', 'busy')
    return OK(`this session -> ${argv[1]} (x); waiting`)
  }
  const { ui, clock, reads } = await boot($, on, w)
  await ui.select({ key: 'account', value: 'personal' })
  await clock.settle()
  await ui.select({ key: 'account', value: 'side' })
  await clock.settle()
  let before = reads()
  await clock.advance(3000)
  // ten steps of 300 ms
  expect(reads() - before).toBe(10)
  await clock.advance(64_000)
  before = reads()
  await clock.advance(3000)
  expect(reads() - before).toBe(0)
  await ui.unmount()
})

// Catches: a toast that promises a move which the app says has to wait.
test('the toast after a press gives the real result', async ($, on) => {
  const w: World = { env: IN_CHAT, running: status('default', 'default', 'on') }
  w.acct = argv => {
    if (argv[1] === 'auto') return OK('on\n')
    w.running = status('default', 'personal', 'waiting', 'login', 'HTTP-401-MARK')
    return OK('this session -> personal (Personal); waiting')
  }
  const { ui, clock, toasts } = await boot($, on, w)
  await ui.select({ key: 'account', value: 'personal' })
  await clock.settle()
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toContain('HTTP-401-MARK')
  await ui.unmount()
})

// Catches: /acct starting a move the pane does not follow until the 20 s tick.
test('after /acct the pane follows the move without waiting for the tick', async ($, on) => {
  const w: World = { env: IN_CHAT, running: status('default', 'default', 'on') }
  w.acct = argv => {
    if (argv[1] === 'personal') w.running = status('default', 'personal', 'moving')
    return OK(argv[1] === 'personal' ? 'this session -> personal (Personal); moving' : 'on\n')
  }
  const { ui, clock } = await boot($, on, w)
  await $.command.run({ command: 'acct', args: 'personal' })
  await clock.settle()
  expect(await line(ui, 'moving')).toMatch(/Personal/)
  w.running = status('personal', 'personal', 'on')
  await clock.advance(1000)
  expect(await runsOn(ui)).toMatch(/Personal/)
  await ui.unmount()
})
