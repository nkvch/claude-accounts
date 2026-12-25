import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { DRAFT_ROW } from './register'

const now = Date.now()
const HOME = '/home/.claude-accounts'
const SID = 'local_1'
const ENV: Record<string, string> = { CLAUDE_ACCOUNTS_APP: '/opt/ca/app', CLAUDE_ACCOUNTS_HOME: HOME, CLAUDE_CODE_HOST_SESSION_ID: SID }
const ROW = {
  plugin: 'subscriptions', component: 'AbovePrompt', requestId: DRAFT_ROW, surface: 'desktop',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 90, scroll: { offset: 0, bodyRows: 1 }, view: {} },
} as const
const week = { fiveReset: now + 36e5, sevenReset: now + 6 * 864e5, at: now }
const LIMITS = {
  default: { five: 29, seven: 88, ...week },
  personal: { five: 95, fiveReset: now - 1000, seven: 1, sevenReset: now + 864e5, at: now },
  side: { five: 1, seven: 1, ...week, error: 'HTTP 401' },
}
const THREE = { default: { label: 'Work' }, personal: { label: 'Personal' }, side: { label: 'Side' } }

function chat(on: On, accounts: Record<string, { label: string }> = THREE) {
  const seen = { runs: [] as string[][], opened: [] as string[] }
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => { seen.opened.push(e.id); return { value: { isPlaced: true } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('env.get', (_, e) => ({ value: ENV[e.name] }))
  on('ui.toast', () => ({ value: undefined }))
  on('fs.read', (_, e) => ({ value: e.path.endsWith('accounts.json') ? JSON.stringify({ accounts }) : e.path.endsWith('limits.json') ? JSON.stringify(LIMITS) : undefined }))
  on('process.run', (_, e) => {
    seen.runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: 'this session -> personal (Personal)', stderr: '' } }
  })
  return seen
}
const settle = () => new Promise(r => setTimeout(r, 50))

test('a chat with no message yet offers every subscription with what is left, and a press moves the chat', async ($, on) => {
  const seen = chat(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount(ROW)
  const label = async (k: string) => (await ui.find({ type: 'Button', key: `draft-${k}` }))?.props.label
  expect(await label('default')).toMatch(/^✓.*12%/)
  expect(await label('personal')).toMatch(/^Personal.*99%/)
  expect(await label('side')).not.toMatch(/%/)

  await ui.press({ key: 'draft-personal' })
  await settle()
  expect(seen.runs.filter(a => a[1] !== 'auto')).toEqual([['/opt/ca/app/acct', 'personal']])
  expect(await label('personal')).toMatch(/^✓/)
  expect(await label('default')).not.toMatch(/^✓/)
  await ui.unmount()
})

test('a press on the picked subscription opens the pane and moves nothing', async ($, on) => {
  const seen = chat(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const before = seen.opened.length
  const ui = await $.ui.mount(ROW)
  await ui.press({ key: 'draft-default' })
  await settle()
  expect(seen.opened.slice(before)).toEqual(['subscriptions'])
  expect(seen.runs.filter(a => a[1] !== 'auto')).toEqual([])
  await ui.unmount()
})

test('with one subscription there is nothing to pick, so no row', async ($, on) => {
  chat(on, { default: { label: 'Work' } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount(ROW)
  expect(await ui.find({ type: 'Button' })).toBeFalsy()
  await ui.unmount()
})
