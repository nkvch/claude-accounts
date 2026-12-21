// The Routines pane: broken and silent launchd routines and the open tails, from what the Hub already keeps.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { HubBlock } from '../types'
import { readHub, waitsFile } from './hub'
import { hm } from './time'

export const ROUTINES_PANE = { id: 'routines', title: 'Routines' }
export const HUB_EVERY_MS = 5 * 60 * 1000

const snapshot = atom({ plugin: 'subscriptions', key: 'hub' } as const, null)

// A slow read that answers after a newer one is dropped.
let seq = 0
async function refresh($: EngineInterface) {
  const mine = ++seq
  try {
    const next = await readHub($)
    if (mine === seq) await update($, snapshot, () => next)
  } catch (err) {
    $.ui.log(`routines: not refreshed: ${String(err)}`, { to: 'debug' })
  }
}

// Set when the tick runs. After a plugin reload the pane may be drawn with no session.start, so it starts it itself.
let armed = false
function arm($: EngineInterface) {
  armed = true
  $.clock.every(HUB_EVERY_MS, () => void refresh($))
}

// The plugin is also installed where there is no Hub: there nothing is polled and no pane pops up unasked.
// Says whether the new chat should open the pane.
export async function startRoutines($: EngineInterface) {
  try {
    if (!(await $.fs.exists(await waitsFile($)))) return false
  } catch (err) {
    $.ui.log(`routines: the Hub was not looked for: ${String(err)}`, { to: 'debug' })
    return false
  }
  arm($)
  void refresh($)
  return true
}

// "14:05" today, "17.12 14:05" otherwise.
const stamp = (ms: number) => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return d.toDateString() === new Date().toDateString() ? hm(d) : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${hm(d)}`
}

export function registerRoutines(on: Parameters<Register>[0]) {
  on('command.run', { command: 'routines' }, async $ => {
    await $.ui.open(ROUTINES_PANE)
    if (!armed) arm($)
    void refresh($)
    return { text: 'Routines pane opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: ROUTINES_PANE.id }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    if (!armed) {
      armed = true
      $.clock.after(0, () => { arm($); void refresh($) })
    }
    const hub = await read($, snapshot)
    if (!hub) return <Text size="footnote" dimColor>Загружаю…</Text>

    const note = (text: string) => <Text size="footnote" dimColor>{text}</Text>
    const failed = (text: string) => <Text size="footnote" color="warning">{text}</Text>
    const section = <T,>(key: string, title: string, block: HubBlock<T>, body: (data: T) => RenderChildren, failure = 'хаб не отвечает') => (
      <Box key={key} flexDirection="column" gap="sm">
        <Text size="footnote" weight="semibold">{title}</Text>
        {'data' in block ? body(block.data) : failed(`${failure}: ${block.error}`)}
      </Box>
    )
    const dated = (key: string, text: string, ts: number) => (
      <Box key={key} flexDirection="column">
        <Text size="footnote">{text}</Text>
        <Text size="caption" dimColor>{stamp(ts * 1000)}</Text>
      </Box>
    )

    return (
      <Box flexDirection="column" gap="lg">
        {section('routines', 'Рутины', hub.routines, ({ bad, healthy, silentUnknown }) => (
          <Box flexDirection="column" gap="sm">
            {bad.map(r => {
              const color = r.kind === 'broken' ? 'error' : 'warning'
              return (
                <Box key={r.name} flexDirection="column" paddingX={1} borderStyle="round" borderColor={color}>
                  <Box flexDirection="row" justifyContent="space-between" gap="sm">
                    <Text weight="semibold">{r.name}</Text>
                    <Text size="caption" color={color}>{r.kind === 'broken' ? 'сломана' : 'молчит'}</Text>
                  </Box>
                  {note(r.why)}
                  {note(r.lastRun ? `последний запуск ${stamp(r.lastRun * 1000)}` : 'запусков не видно')}
                </Box>
              )
            })}
            <Box key="healthy">{note(bad.length ? `ещё ${healthy} в порядке` : `все ${healthy} в порядке`)}</Box>
            {silentUnknown && note('молчание не проверялось')}
          </Box>
        ))}
        {section('important', 'Важное', hub.important, notes => (
          <Box flexDirection="column" gap="sm">
            {notes.length === 0 && note('пусто')}
            {notes.map((n, i) => dated(`note-${i}`, n.text, n.ts))}
          </Box>
        ))}
        {section('proactive', 'Проактивный агент', hub.proactive, ({ pending, finding }) => (
          <Box flexDirection="column" gap="sm">
            {pending.length > 0 && <Text size="footnote" color="warning">{`Ждут ответа: ${pending.length}`}</Text>}
            {pending.map((q, i) => dated(`question-${i}`, q.text, q.ts))}
            {finding ? dated('finding', finding.text, finding.ts) : note('находок нет')}
          </Box>
        ))}
        {section('waits', 'data' in hub.waits ? `Ждём (${hub.waits.data.length})` : 'Ждём', hub.waits, waits => (
          <Box flexDirection="column" gap="sm">
            {waits.length === 0 && note('открытых ожиданий нет')}
            {waits.map((w, i) => (
              <Box key={`wait-${i}`} flexDirection="column">
                <Text size="footnote" weight="semibold">{w.who}</Text>
                <Text size="footnote" dimColor wrap="truncate-end">{w.what}</Text>
              </Box>
            ))}
          </Box>
        ), 'реестр ожиданий не читается')}
        {note(`Обновлено в ${stamp(hub.at)}`)}
      </Box>
    )
  })
}
