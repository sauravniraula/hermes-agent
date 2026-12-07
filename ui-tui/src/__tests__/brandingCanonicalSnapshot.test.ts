import { PassThrough } from 'stream'

import { renderSync } from '@hermes/ink'
import { canonicalResult } from '@hermes/shared/gateway-canonical'
import type { SessionInfo } from '@hermes/shared/gateway-types'
import React from 'react'
import { describe, expect, it } from 'vitest'

import { SessionPanel } from '../components/branding.js'
import { DEFAULT_THEME } from '../theme.js'

// A canonical gateway's create/resume snapshot carries main's banner inventory
// (gateway/session_local_inventory.py). The TUI renders main's banner from it
// unchanged: tools by toolset, skills by category, MCP servers, and the
// "N tools · M skills · K MCP" footer — never a narrow-snapshot placeholder.

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const snapshot = {
  authority_epoch: 3,
  execution_generation: 0,
  info: {
    branch: 'main',
    cwd: '/work/repo',
    desktop_protocol: 'hermes-gateway-v1',
    lazy: true,
    mcp_servers: [
      { connected: true, name: 'nous-support', status: 'connected', tools: 6, transport: 'http' },
      { connected: false, disabled: true, name: 'linear', status: 'disabled', tools: 0, transport: 'stdio' }
    ],
    model: 'anthropic/claude-opus-5.5',
    profile_id: '/home/u/.hermes',
    profile_name: 'default',
    provider: 'nous',
    reasoning_effort: 'high',
    release_date: '2026.9.24',
    skills: { creative: ['ascii-art'], research: ['arxiv', 'blogwatcher'] },
    source: 'tui',
    tools: { file: ['patch', 'read_file', 'search_files', 'write_file'], terminal: ['process', 'terminal'] },
    version: '0.18.0'
  },
  last_sequence: 0,
  message_count: 0,
  messages: [],
  pending: [],
  prompts: [],
  replay_epoch: 'r',
  revision: 0,
  running: false,
  session_id: 'local-abc',
  stored_session_id: 'local-abc',
  subscription_id: 'sub'
}

async function render(info: SessionInfo, columns = 140): Promise<string> {
  const stdout = new PassThrough()
  const stdin = new PassThrough()
  const stderr = new PassThrough()

  Object.assign(stdout, { columns, isTTY: false, rows: 60 })
  Object.assign(stdin, { isTTY: false })
  Object.assign(stderr, { isTTY: false })
  let captured = ''
  stdout.on('data', chunk => {
    captured += chunk.toString()
  })

  // appLayout passes the composer width as maxWidth; mirror that (the stub stdout's columns don't reach useStdout).
  const element = React.createElement(SessionPanel, { info, maxWidth: columns, sid: 'local-abc', t: DEFAULT_THEME })

  const instance = renderSync(element, {
    patchConsole: false,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream
  })

  try {
    await delay(20)

    // eslint-disable-next-line no-control-regex
    return captured.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
  } finally {
    instance.unmount()
    instance.cleanup()
  }
}

describe('banner from a canonical session snapshot', () => {
  it('renders model, dir, toolsets, skills and MCP from the inventory', async () => {
    const { info } = canonicalResult('session.create', snapshot)
    const frame = await render(info, 100)

    expect(frame).toContain('v0.18.0 (2026.9.24)')
    expect(frame).toContain('claude-opus-5.5')
    expect(frame).toContain('/work/repo')
    expect(frame).toContain('local-abc')
    expect(frame).toMatch(/Toolsets\s+2/)
    expect(frame).toMatch(/● file 4/)
    expect(frame).toMatch(/● terminal 2/)
    expect(frame).toMatch(/3 skills in 2 categories/)
    expect(frame).toMatch(/nous-support[\s\u00a0]6/)
    expect(frame).toMatch(/1 MCP connected/)
    expect(frame).not.toMatch(/not exposed by this runtime/)
  })

  it('marks eager and deferred toolsets and says what the prompt lists', async () => {
    const { info } = canonicalResult('session.create', {
      ...snapshot,
      info: {
        ...snapshot.info,
        prompt_inventory: {
          deferred_listed: false,
          deferred_tools: 7,
          eager_tools: 6,
          skills_listed: false,
          skills_pinned: ['writing-skills'],
          toolsets: [
            { eager: 4, name: 'file', tools: 4 },
            { eager: 0, name: 'skills', tools: 4 },
            { eager: 2, name: 'terminal', tools: 2 },
            { eager: 0, name: 'web', tools: 3 }
          ]
        }
      }
    })

    const frame = await render(info, 100)

    expect(frame).toMatch(/Toolsets\s+4/)
    expect(frame).toMatch(/● file 4/)
    expect(frame).toMatch(/○ skills 4/)
    expect(frame).toMatch(/○ web 3/)
    expect(frame).toMatch(/6 eager · 7 deferred · deferred catalog not listed in prompt/)
    expect(frame).toMatch(/index not listed in prompt · pinned: writing-skills/)
  })

  it.each([60, 80, 100, 160, 240])('keeps every row inside the card at %i columns', async columns => {
    const ts = (name: string, tools: number, eager = 0) => ({ eager, name, tools })

    const { info } = canonicalResult('session.create', {
      ...snapshot,
      info: {
        ...snapshot.info,
        cwd: '/Users/someone/projects/a-rather-long-directory-name/that-keeps-going/and-going',
        mcp_servers: [
          { connected: true, name: 'linear', status: 'connected', tools: 84, transport: 'stdio' },
          { connected: true, name: 'neon', status: 'connected', tools: 145, transport: 'stdio' },
          { connected: true, name: 'excalidraw-obsidian', status: 'connected', tools: 12, transport: 'stdio' }
        ],
        prompt_inventory: {
          deferred_listed: false,
          deferred_tools: 270,
          eager_tools: 6,
          skills_listed: false,
          skills_pinned: [],
          toolsets: [
            ts('browser', 1), ts('clarify', 1), ts('code_execution', 1), ts('delegation', 1), ts('desktop_ui', 10),
            ts('file', 4, 4), ts('mcp-excalidraw-obsidian', 12), ts('mcp-linear', 84), ts('mcp-neon', 145),
            ts('skills', 3), ts('terminal', 2, 2), ts('web', 2)
          ]
        }
      }
    })

    const frame = await render(info, columns)
    // The capture can hold several frames; check the last complete card.
    const bottom = frame.lastIndexOf('╯')
    const card = frame.slice(frame.lastIndexOf('╭', bottom), bottom + 1).split('\n')
    const widths = new Set(card.map(line => [...line].length))

    expect(card.length).toBeGreaterThan(4)
    expect(widths.size).toBe(1)
    expect([...widths][0]).toBeLessThan(columns)
    // Fills the width it is given (2 columns kept clear of the edge), not just a left section.
    expect([...widths][0]).toBe(columns - 2)

    for (const line of card.slice(1, -1)) {
      expect(line.startsWith('│') && line.endsWith('│')).toBe(true)
    }

    const text = card.map(line => line.slice(1, -1).trim()).join(' ')
    expect(text).toContain('○ mcp-neon 145')

    if (columns >= 128) {
      // Wide: session, toolsets and prompt columns side by side on the first row.
      const first = card[1] ?? ''
      expect(first).toContain('Hermes Agent')
      expect(first).toContain('Toolsets')
      expect(first).toContain('Tools')
    } else {
      expect(text.replace(/\s+/g, ' ')).toContain('deferred catalog not listed in prompt')
      expect(text).toContain('(3 MCP connected)')
    }
  })

  it('renders the card, not a placeholder, before the inventory arrives', async () => {
    const { info } = canonicalResult('session.resume', {
      ...snapshot,
      info: { desktop_protocol: 'hermes-gateway-v1', lazy: true, model: 'anthropic/claude-opus-5.5', version: '0.18.0' }
    })

    const frame = await render(info)

    expect(frame).toMatch(/Toolsets/)
    expect(frame).toMatch(/loading tools/)
    expect(frame).toMatch(/Skills/)
    expect(frame).toContain('v0.18.0')
    expect(frame).not.toMatch(/not exposed by this runtime/)
  })
})
