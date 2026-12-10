import { PassThrough } from 'node:stream'

import { renderSync, stringWidth } from '@hermes/ink'
import React from 'react'
import stripAnsi from 'strip-ansi'
import { expect, it } from 'vitest'

import { buildProcessRows, PROCESS_RETAIN_SECONDS, type ProcessEntry } from '../app/processRoster.js'
import { AgentsPanelView, buildProcessBlock, splitDockBudget } from '../components/agentsPanel.js'
import { buildAgentRows, dockRowLimit } from '../lib/agentRows.js'
import { PROCESS_GLYPH } from '../lib/processGlyph.js'
import { DEFAULT_THEME } from '../theme.js'
import type { SubagentProgress } from '../types.js'

const NOW = 1_000_000_000

const agent = (id: string): SubagentProgress => ({
  id,
  goal: 'Investigate authentication handshake',
  depth: 0,
  index: 0,
  parentId: null,
  notes: [],
  tools: ['read_file auth.ts'],
  thinking: [],
  toolCount: 1,
  taskCount: 1,
  startedAt: NOW * 1000 - 5000,
  status: 'running'
})

const running: ProcessEntry = {
  session_id: 'proc_run',
  command: 'npm run build\n',
  status: 'running',
  uptime_seconds: 42,
  output_preview: 'compiling…\nbundled 300 modules\n\n'
}

const exited = (id: string, exitedAgoSeconds: number, exitCode = 0): ProcessEntry => ({
  session_id: id,
  command: 'pytest tests/',
  status: 'exited',
  uptime_seconds: 12 + exitedAgoSeconds,
  exit_code: exitCode,
  exited_at: NOW - exitedAgoSeconds,
  completion_reason: 'exited'
})

const paint = (element: React.ReactElement, rows = 30): string => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows })
  const frames: string[] = []
  stdout.on('data', chunk => frames.push(chunk.toString()))

  const view = renderSync(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream
  })

  view.unmount()
  view.cleanup()

  return stripAnsi(frames.join(''))
}

it('keeps running processes, ages finished ones out after the retention window, and carries the exit verdict', () => {
  const rows = buildProcessRows(
    [exited('old', PROCESS_RETAIN_SECONDS + 1), exited('fresh', 5, 1), running, exited('killed', 2)],
    NOW * 1000
  )

  expect(rows.map(r => r.id)).toEqual(['proc_run', 'killed', 'fresh'])
  expect(rows[0]).toMatchObject({ status: 'running', detail: 'last: bundled 300 modules', elapsedSeconds: 42 })
  expect(rows[2]).toMatchObject({ status: 'failed', detail: 'exit 1 · 5s ago', elapsedSeconds: 12 })
  // A running process that never printed reads as running, not perpetually "starting".
  expect(buildProcessRows([{ ...running, output_preview: '' }], NOW * 1000)[0]).toMatchObject({
    status: 'running',
    detail: 'running · no output'
  })
  // A checkpoint-recovered exit without a timestamp never lingers as a phantom row.
  expect(buildProcessRows([{ ...exited('x', 1), exited_at: null }], NOW * 1000)).toEqual([])
})

it('reads the shared owner row shape (started_epoch + output_tail), ticking with the dock clock', () => {
  // gateway/session_ancillary.py::process_snapshot sends no uptime_seconds / output_preview.
  const owner: ProcessEntry = {
    session_id: 'proc_owner',
    command: 'ssh host -- install',
    status: 'running',
    exit_code: null,
    started_epoch: NOW - 95,
    exited_at: null,
    completion_reason: null,
    output_tail: 'fetching v0.2.6\nunpacking\n'
  }

  expect(buildProcessRows([owner], NOW * 1000)[0]).toMatchObject({ elapsedSeconds: 95, detail: 'last: unpacking' })
  // Between polls the same snapshot keeps counting off the 1 s dock tick.
  expect(buildProcessRows([owner], (NOW + 3) * 1000)[0]).toMatchObject({ elapsedSeconds: 98 })
  // Once exited, elapsed freezes at its run time.
  const done = { ...owner, status: 'exited', exit_code: 0, exited_at: NOW - 5, completion_reason: 'exited' }
  expect(buildProcessRows([done], NOW * 1000)[0]).toMatchObject({ elapsedSeconds: 90, detail: 'exit 0 · 5s ago' })
})

it('uses process glyphs every terminal draws one cell wide, so the ticking row redraws in place', () => {
  // ⚙/✔ are emoji-capable: Ink counts 2 cells, many terminals draw 1, and the
  // incremental redraw of the elapsed digits lands a column off (`01s`, `524s`).
  for (const { glyph } of Object.values(PROCESS_GLYPH)) {
    expect(stringWidth(glyph), glyph).toBe(1)
    expect(/\p{Extended_Pictographic}/u.test(glyph), glyph).toBe(false)
  }
})

it('paints a Processes block under the agents without letting either block hide the other', () => {
  const agents = Array.from({ length: 6 }, (_, i) => agent(`child-${i}`))
  const processes = buildProcessRows([running, exited('fresh', 5)], NOW * 1000)
  const limit = dockRowLimit(30)
  const budget = splitDockBudget(limit, agents.length, processes.length)
  expect(budget.agents).toBeGreaterThanOrEqual(1)
  expect(budget.processes).toBeGreaterThanOrEqual(1)
  expect(budget.agents + budget.processes).toBeLessThanOrEqual(Math.max(limit, 2))

  const agentRows = buildAgentRows(agents, [], NOW * 1000, budget.agents)
  const block = buildProcessBlock(processes, budget.processes)
  const text = paint(<AgentsPanelView cols={80} {...agentRows} processes={block} t={DEFAULT_THEME} />)

  expect(text).toContain('npm run build')
  expect(text.indexOf('live agents')).toBeGreaterThanOrEqual(0)
  expect(text.indexOf('live agents')).toBeLessThan(text.indexOf('npm run build'))

  // Processes alone still surface the dock, with the expand/collapse controls on their heading.
  const alone = paint(
    <AgentsPanelView
      cols={80}
      {...buildAgentRows([], [], NOW * 1000)}
      processes={buildProcessBlock(processes, limit)}
      t={DEFAULT_THEME}
    />
  )

  expect(alone).toContain('npm run build')
  expect(alone).toContain('pytest tests/')

  const collapsed = paint(<AgentsPanelView collapsed cols={80} {...agentRows} processes={block} t={DEFAULT_THEME} />)

  expect(collapsed.trim().split('\n')).toHaveLength(1)
})
