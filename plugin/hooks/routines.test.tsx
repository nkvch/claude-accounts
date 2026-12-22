import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { FEED, IMPORTANT, KEYS, REPORT, STATUS, WAITING } from './hub.fixtures'
import { HUB_EVERY_MS, WAITS_SHOWN } from './routines'

const PANE = {
  plugin: 'subscriptions', component: 'Pane', requestId: 'routines',
  props: { title: 'Routines', isFocused: false, bodyColumns: 44, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

type World = {
  status?: unknown
  report?: unknown
  important?: unknown
  feed?: unknown
  waiting?: unknown
  // the key watcher's file as it is on disk; absent when it has not run
  keys?: string
  // endpoint -> what curl prints on stderr when it fails
  down?: Record<string, string>
  noHub?: boolean
}
type $ = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const ENV: Record<string, string> = { HOME: '/home/u' }
const KEYS_FILE = '/home/u/Programming/Hub/features/proactive-agent/keys_status.json'
const done = (exitCode: number, stdout: string, stderr = '') => ({ value: { exitCode, stdout, stderr } })

async function boot($: $, on: On, w: World) {
  const opened: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  const files: Record<string, string | undefined> = {
    '/home/u/Programming/Hub/registries/waiting.json': w.noHub ? undefined : JSON.stringify(w.waiting ?? WAITING),
    [KEYS_FILE]: w.keys,
  }
  on('fs.exists', (_, e) => ({ value: files[e.path] !== undefined }))
  on('fs.read', (_, e) => ({ value: files[e.path] }))
  on('process.run', (_, e) => {
    const url = e.argv.at(-1) ?? ''
    const body = url.includes('/routines/status') ? ['routines/status', w.status ?? STATUS] as const
      : url.includes('/routines/report') ? ['routines/report', w.report ?? REPORT] as const
      : url.includes('/notify/important') ? ['notify/important', w.important ?? IMPORTANT] as const
      : url.includes('/proactive/feed') ? ['proactive/feed', w.feed ?? FEED] as const
      : undefined
    if (!body) return done(0, '')
    const why = w.down?.[body[0]]
    return why ? done(22, '', why) : done(0, JSON.stringify(body[1]))
  })
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await clock.settle()
  const has = async (text: string) => !!(await ui.find({ type: 'Text', text: new RegExp(text) }))
  const block = async (key: string) => (await ui.find({ type: 'Box', key }))?.text ?? ''
  return { ui, clock, opened, has, block }
}

test('broken and silent routines are listed with the reason, the healthy ones are only counted', async ($, on) => {
  const { block } = await boot($, on, {})
  const text = await block('routines')
  expect(text).toMatch(/Gym sync/)
  expect(text).toMatch(/WHY-BROKEN/)
  expect(text).toMatch(/Mail monitor/)
  expect(text).toMatch(/WHY-SILENT/)
  expect(text).not.toMatch(/Dashboard|Vacancy watch/)
  expect(await block('healthy')).toMatch(/\b2\b/)
})

test('without the report the broken ones still come from the status and no error is shown', async ($, on) => {
  const { block } = await boot($, on, { down: { 'routines/report': 'REASON-404' } })
  const text = await block('routines')
  expect(text).toMatch(/Gym sync/)
  expect(text).not.toMatch(/REASON-404/)
  expect(text).not.toMatch(/Mail monitor/)
  expect(await block('healthy')).toMatch(/\b3\b/)
})

test('a failed endpoint says why in its own block and the other blocks stay', async ($, on) => {
  const { block } = await boot($, on, { down: { 'routines/status': 'REASON-STATUS', 'proactive/feed': 'REASON-FEED' } })
  expect(await block('routines')).toMatch(/REASON-STATUS/)
  expect(await block('proactive')).toMatch(/REASON-FEED/)
  expect(await block('proactive')).not.toMatch(/FINDING/)
  expect(await block('important')).toMatch(/NOTICE-ONE/)
  expect(await block('waits')).toMatch(/WAIT-OPEN/)
})

test('an answer of the wrong shape is a failure of its block, not an empty block', async ($, on) => {
  const { block } = await boot($, on, { important: { error: 'ERROR-BODY' }, waiting: { nothing: [] } })
  expect(await block('important')).toMatch(/хаб не отвечает/)
  expect(await block('waits')).toMatch(/не читается/)
  expect(await block('proactive')).toMatch(/FINDING-LATEST/)
})

test('the latest run that found something is shown, newer empty runs are skipped', async ($, on) => {
  const { block } = await boot($, on, {})
  const text = await block('proactive')
  expect(text).toMatch(/FINDING-LATEST/)
  expect(text).not.toMatch(/EMPTY-NEWEST|FINDING-OLDER/)
})

test('questions the proactive agent is still waiting on are shown, with the fallback text of an old entry', async ($, on) => {
  const { block } = await boot($, on, {})
  const text = await block('proactive')
  expect(text).toMatch(/QUESTION-OPEN/)
  expect(text).toMatch(/FALLBACK-WHAT/)
})

test('only open waits are shown', async ($, on) => {
  const { block } = await boot($, on, {})
  const text = await block('waits')
  expect(text).toMatch(/WAIT-OPEN/)
  expect(text).toMatch(/WAIT-SECOND/)
  expect(text).not.toMatch(/WAIT-CLOSED/)
})

test('the pane takes a changed answer on the next refresh', async ($, on) => {
  const w: World = {}
  const { block, clock } = await boot($, on, w)
  expect(await block('important')).not.toMatch(/NOTICE-NEW/)
  w.important = [{ ...IMPORTANT[0], text: 'NOTICE-NEW' }]
  await clock.advance(HUB_EVERY_MS)
  expect(await block('important')).toMatch(/NOTICE-NEW/)
})

test('a new chat opens the pane only on a machine that has the Hub', async ($, on) => {
  const { opened } = await boot($, on, {})
  expect(opened).toContain('routines')
})

test('without the Hub a new chat does not open the pane, and /hub still does', async ($, on) => {
  const { opened, clock } = await boot($, on, { noHub: true })
  expect(opened).not.toContain('routines')
  await $.command.run({ command: 'hub', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 144 } })
  await clock.settle()
  expect(opened).toContain('routines')
})

const silentReport = (gap: unknown) => ({ ...REPORT, routines: [{ ...REPORT.routines[0], gap }] })

test('a silent routine that came back is told apart from one that is still silent', async ($, on) => {
  const w: World = { report: silentReport({ from: 1797526275, to: 1797885617, open: false }) }
  const { block, clock } = await boot($, on, w)
  expect(await block('recovered:Mail monitor')).toMatch(/WHY-SILENT/)
  expect(await block('silent:Mail monitor')).toBe('')
  for (const gap of [{ from: 1797526275, to: 1797885617, open: true }, null]) {
    w.report = silentReport(gap)
    await clock.advance(HUB_EVERY_MS)
    expect(await block('silent:Mail monitor')).toMatch(/WHY-SILENT/)
    expect(await block('recovered:Mail monitor')).toBe('')
  }
})

test('only the first paragraph of the latest finding is shown', async ($, on) => {
  const feed = { ...FEED, runs: [{ ...FEED.runs[2], text: '\n\nPARA-ONE\nSAME-PARA\n\nPARA-TWO\n\nPARA-THREE' }] }
  const { block } = await boot($, on, { feed })
  const text = await block('proactive')
  expect(text).toMatch(/PARA-ONE/)
  expect(text).toMatch(/SAME-PARA/)
  expect(text).not.toMatch(/PARA-TWO|PARA-THREE/)
})

test('the error text of a failed run is not presented as a finding', async ($, on) => {
  const failed = { ...FEED.runs[2], ts: 1797880000, text: 'MODEL-ERROR', rc: 1 }
  const good = { ...FEED.runs[2], rc: 0 }
  const { block } = await boot($, on, { feed: { ...FEED, runs: [good, failed] } })
  const text = await block('proactive')
  expect(text).not.toMatch(/MODEL-ERROR/)
  expect(text).toMatch(/FINDING-LATEST/)
})

test('waits past the cap are counted instead of listed', async ($, on) => {
  const waits = Array.from({ length: WAITS_SHOWN + 2 }, (_, i) => ({ who: 'Someone', what: `WAIT-${i};`, done: null }))
  const { block } = await boot($, on, { waiting: { waits } })
  const text = await block('waits')
  expect(text).toMatch(new RegExp(`WAIT-${WAITS_SHOWN - 1};`))
  expect(text).not.toMatch(new RegExp(`WAIT-${WAITS_SHOWN};`))
  expect(await block('waits-more')).toMatch(/\b2\b/)
})

test('keys that need attention are listed with the days left or the error', async ($, on) => {
  const { block } = await boot($, on, { keys: JSON.stringify(KEYS) })
  expect(await block('key:soon:KEY-SOON')).toMatch(/\b6\b/)
  expect(await block('key:expired:KEY-EXPIRED')).toMatch(/\b3\b/)
  expect(await block('key:dead:KEY-DEAD')).toMatch(/REASON-DEAD/)
})

test('working keys are only counted', async ($, on) => {
  const { block } = await boot($, on, { keys: JSON.stringify(KEYS) })
  expect(await block('keys')).not.toMatch(/KEY-FINE|KEY-GOOD/)
  expect(await block('keys-ok')).toMatch(/\b2\b/)
})

test('a key that could not be checked is counted and not raised as an alarm', async ($, on) => {
  const { block } = await boot($, on, { keys: JSON.stringify(KEYS) })
  expect(await block('keys')).not.toMatch(/KEY-MYSTERY|REASON-UNKNOWN/)
  expect(await block('keys-unknown')).toMatch(/\b1\b/)
})

test('a key watcher that has not run yet is not a failure', async ($, on) => {
  const { block } = await boot($, on, {})
  expect(await block('keys-missing')).not.toBe('')
  expect(await block('keys-failed')).toBe('')
})

for (const [what, keys] of [['is not JSON', '{BROKEN'], ['is not a list', '{"keys":[]}'], ['has an unheard-of state', '[{"name":"K","state":"fine"}]']] as const) {
  test(`a keys file that ${what} fails its own block only`, async ($, on) => {
    const { block } = await boot($, on, { keys })
    expect(await block('keys-failed')).not.toBe('')
    expect(await block('keys-missing')).toBe('')
    expect(await block('waits')).toMatch(/WAIT-OPEN/)
    expect(await block('routines')).toMatch(/Gym sync/)
  })
}
