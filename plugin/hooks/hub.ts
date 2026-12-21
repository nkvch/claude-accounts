// Reads what the Hub already keeps: its local API and its registry of open waits. Nothing is written.
import type { EngineInterface } from 'claude-code'

import type { HubBlock, HubSnapshot, Routines } from '../types'
import { latestFinding, openWaits, parseImportant, parseReport, parseStatus, sortRoutines } from './hub-parse'

const API = 'http://127.0.0.1:8765/api'

// Only a function declaration may be handed `$` from another file, so every helper here is one.
export async function waitsFile($: EngineInterface) {
  return `${(await $.env.get('HOME')) ?? ''}/Programming/Hub/registries/waiting.json`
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

// The status says what launchd knows; the report adds the silent ones. Without the report the status still shows.
async function routines($: EngineInterface): Promise<Routines> {
  const [status, report] = await Promise.all([
    get($, 'routines/status').then(parseStatus),
    block($, 'routines report', () => get($, 'routines/report?days=7').then(parseReport)),
  ])
  return 'data' in report
    ? sortRoutines(status, report.data)
    : { ...sortRoutines(status, null), reportError: report.error }
}

export async function readHub($: EngineInterface): Promise<HubSnapshot> {
  const [launchd, important, proactive, waits] = await Promise.all([
    block($, 'routines', () => routines($)),
    block($, 'important', () => get($, 'notify/important').then(parseImportant)),
    block($, 'proactive feed', () => get($, 'proactive/feed').then(latestFinding)),
    block($, 'waits', async () => {
      const file = await $.fs.read(await waitsFile($))
      if (typeof file !== 'string') throw new Error('файла нет')
      return openWaits(JSON.parse(file))
    }),
  ])
  return { at: Date.now(), routines: launchd, important, proactive, waits }
}
