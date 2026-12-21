import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { FEED, IMPORTANT, REPORT, STATUS, WAITING } from './hub.fixtures'
import { HUB_EVERY_MS } from './routines'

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
  // endpoint -> what curl prints on stderr when it fails
  down?: Record<string, string>
  noHub?: boolean
}
type $ = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const ENV: Record<string, string> = { HOME: '/home/u' }
const done = (exitCode: number, stdout: string, stderr = '') => ({ value: { exitCode, stdout, stderr } })

async function boot($: $, on: On, w: World) {
  const opened: string[] = []
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('fs.exists', (_, e) => ({ value: !w.noHub && e.path === '/home/u/Programming/Hub/registries/waiting.json' }))
  on('fs.read', (_, e) => ({
    value: e.path === '/home/u/Programming/Hub/registries/waiting.json' && !w.noHub ? JSON.stringify(w.waiting ?? WAITING) : undefined,
  }))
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

test('without the Hub a new chat does not open the pane, and /routines still does', async ($, on) => {
  const { opened, clock } = await boot($, on, { noHub: true })
  expect(opened).not.toContain('routines')
  await $.command.run({ command: 'routines', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 144 } })
  await clock.settle()
  expect(opened).toContain('routines')
})
