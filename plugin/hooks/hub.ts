// Reads what the Hub already keeps: its local API, its registry of open waits and the key watcher's file. Nothing is written.
import type { EngineInterface } from 'claude-code'

import type { HubBlock, HubSnapshot, Routines } from '../types'
import { openWaits, parseImportant, parseKeys, parseProactive, parseReport, parseStatus, sortRoutines } from './hub-parse'

const API = 'http://127.0.0.1:8765/api'

// Only a function declaration may be handed `$` from another file, so every helper here is one.
export async function waitsFile($: EngineInterface) {
  return `${(await $.env.get('HOME')) ?? ''}/Programming/Hub/registries/waiting.json`
}

async function keys($: EngineInterface) {
  const path = `${(await $.env.get('HOME')) ?? ''}/Programming/Hub/features/proactive-agent/keys_status.json`
  if (!(await $.fs.exists(path))) return null
  const file = await $.fs.read(path)
  if (typeof file !== 'string') throw new Error('файл не читается')
  return parseKeys(JSON.parse(file))
}

async function get($: EngineInterface, path: string): Promise<unknown> {
  const { exitCode, stdout, stderr } = await $.process.run(['curl', '-fsS', '-m', '20', '-H', 'X-Hub: 1', `${API}/${path}`], { timeoutMs: 25000 })
  if (exitCode !== 0) throw new Error(stderr.trim() || `curl вышел с кодом ${exitCode}`)
  return JSON.parse(stdout)
}

async function block<T>($: EngineInterface, what: string, make: () => Promise<T>): Promise<HubBlock<T>> {
  try {
    return { data: await make() }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    $.ui.log(`routines: ${what} not read: ${why}`, { to: 'debug' })
    return { error: why }
  }
}

// The status says what launchd knows; the report, when the Hub has it, adds the silent ones.
async function routines($: EngineInterface): Promise<Routines> {
  const [status, report] = await Promise.all([
    get($, 'routines/status').then(parseStatus),
    block($, 'routines report', () => get($, 'routines/report?days=7').then(parseReport)),
  ])
  return 'data' in report
    ? sortRoutines(status, report.data)
    : { ...sortRoutines(status, null), silentUnknown: true }
}

export async function readHub($: EngineInterface): Promise<HubSnapshot> {
  const [launchd, important, proactive, waits, watched] = await Promise.all([
    block($, 'routines', () => routines($)),
    block($, 'important', () => get($, 'notify/important').then(parseImportant)),
    block($, 'proactive feed', () => get($, 'proactive/feed').then(parseProactive)),
    block($, 'waits', async () => {
      const file = await $.fs.read(await waitsFile($))
      if (typeof file !== 'string') throw new Error('файла нет')
      return openWaits(JSON.parse(file))
    }),
    block($, 'keys', () => keys($)),
  ])
  return { at: Date.now(), routines: launchd, important, proactive, waits, keys: watched }
}
