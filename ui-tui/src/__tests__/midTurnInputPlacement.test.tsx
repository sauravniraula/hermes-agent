import { PassThrough } from 'node:stream'

import { renderSync, Text } from '@hermes/ink'
import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { submitPrompt } from '../app/submissionCore.js'
import { turnController } from '../app/turnController.js'
import { getTurnState, resetTurnState } from '../app/turnStore.js'
import { patchUiState, resetUiState } from '../app/uiStore.js'
import { useComposerState } from '../app/useComposerState.js'
import { useSubmission } from '../app/useSubmission.js'
import { MessageLine } from '../components/messageLine.js'
import { StreamingAssistant } from '../components/streamingAssistant.js'
import type { GatewayClient } from '../gatewayClient.js'
import { DEFAULT_THEME } from '../theme.js'
import type { Msg } from '../types.js'

beforeEach(() => {
  resetUiState()
  resetTurnState()
  turnController.fullReset()
  patchUiState({ sid: 'owner', showReasoning: true, streaming: true })
})

afterEach(() => turnController.fullReset())

const calls = () => ({
  appendMessage: vi.fn<(row: Msg) => void>(),
  enqueue: vi.fn(),
  expand: (text: string) => text,
  gw: { request: vi.fn().mockResolvedValue({ status: 'streaming' }) } as unknown as GatewayClient,
  setLastUserMsg: vi.fn(),
  sys: vi.fn()
})

function mount() {
  const deps = calls()
  const submitRef = { current: vi.fn() }
  const slashRef = { current: vi.fn().mockReturnValue(true) }
  let submission!: ReturnType<typeof useSubmission>

  function Harness() {
    const composer = useComposerState({ gw: deps.gw, submitRef, sys: deps.sys })
    submission = useSubmission({
      ...deps,
      composerActions: composer.actions,
      composerRefs: composer.refs,
      composerState: composer.state,
      slashRef,
      submitRef
    })

    return <Text>Composer</Text>
  }

  const output = Object.assign(new PassThrough(), { columns: 80, isTTY: false, rows: 20 })

  const ink = renderSync(<Harness />, {
    patchConsole: false,
    stderr: new PassThrough() as never,
    stdin: new PassThrough() as never,
    stdout: output as never
  })

  return {
    ...deps,
    close() {
      ink.unmount()
      ink.cleanup()
    },
    send: (text: string) => submission.dispatchSubmission(text),
    slash: slashRef.current
  }
}

const rows = (segments: Msg[]) =>
  segments.flatMap(msg => [msg.thinking, ...(msg.tools ?? []), msg.text].filter(Boolean))

it('places an explicit /btw between the reasoning received before and after Enter', () => {
  const app = mount()
  const command = '/btw what does this mean?'

  try {
    patchUiState({ busy: true })
    turnController.recordReasoningDelta('first thought')
    app.send(command)
    turnController.recordReasoningDelta('second thought')

    expect(app.slash).toHaveBeenCalledExactlyOnceWith(command, expect.anything())
    expect(app.appendMessage).not.toHaveBeenCalled()
    expect(rows(getTurnState().streamSegments)).toEqual(['first thought', command, 'second thought'])
    expect(rows(turnController.recordMessageComplete({ text: 'answer' }).finalMessages)).toEqual([
      'first thought',
      command,
      'second thought',
      'answer'
    ])
  } finally {
    app.close()
  }
})

it('places an explicit /steer after buffered narration and tool output, before subsequent output', () => {
  const app = mount()
  const command = '/steer use the shorter explanation'

  try {
    patchUiState({ busy: true })
    turnController.recordToolComplete('t1', 'terminal', 'first tool result')
    turnController.recordMessageDelta({ text: 'before Enter' })
    app.send(command)
    turnController.recordToolComplete('t2', 'read_file', 'second tool result')
    turnController.recordMessageDelta({ text: 'after Enter' })

    expect(app.slash).toHaveBeenCalledExactlyOnceWith(command, expect.anything())
    expect(app.appendMessage).not.toHaveBeenCalled()
    expect(rows(turnController.recordMessageComplete({ text: 'before Enter after Enter' }).finalMessages)).toEqual([
      expect.stringContaining('first tool result'),
      'before Enter',
      command,
      expect.stringContaining('second tool result'),
      'after Enter'
    ])
  } finally {
    app.close()
  }
})

it('keeps a plain legacy mid-turn input after unpainted streamed text', () => {
  const deps = calls()
  patchUiState({ busy: true })
  turnController.recordMessageDelta({ text: 'assistant first' })
  submitPrompt('user next', deps, true, undefined, { skipDetectDrop: true })

  expect(deps.gw.request).toHaveBeenCalledWith('prompt.submit', { session_id: 'owner', text: 'user next' })
  expect(deps.appendMessage).not.toHaveBeenCalled()
  expect(rows(turnController.recordMessageComplete({ text: 'assistant first assistant last' }).finalMessages)).toEqual([
    'assistant first',
    'user next',
    'assistant last'
  ])
})

it('renders tools already on screen above the input and newly started tools below it', () => {
  const app = mount()
  const command = '/steer place this in the middle'

  try {
    patchUiState({ busy: true })
    turnController.recordToolStart('before', 'tool_before_send', '')
    app.send(command)
    turnController.recordToolStart('after', 'tool_after_send', '')

    const stdout = Object.assign(new PassThrough(), { columns: 100, isTTY: false, rows: 30 })
    let output = ''
    stdout.on('data', chunk => {
      output += chunk.toString()
    })

    const ink = renderSync(
      <StreamingAssistant
        cols={100}
        detailsMode="expanded"
        detailsModeCommandOverride={false}
        progress={{ showProgressArea: true }}
      />,
      {
        patchConsole: false,
        stderr: new PassThrough() as never,
        stdin: new PassThrough() as never,
        stdout: stdout as never
      }
    )

    const frame = output
    ink.unmount()
    ink.cleanup()

    expect(frame).toMatch(/Tool Before Send[\s\S]*\/steer place this in the middle[\s\S]*Tool After Send/)
  } finally {
    app.close()
  }
})

const sideAnswer: Msg = {
  kind: 'side-answer',
  role: 'system',
  text: [
    '[btw "status?"] Still running.',
    ...Array.from({ length: 10 }, (_, i) => `Pending review ${i + 1}: the launch checklist still needs sign-off.`),
    'Final line: hold until approval.'
  ].join('\n')
}

const paint = (node: React.ReactNode) => {
  const stdout = Object.assign(new PassThrough(), { columns: 100, isTTY: false, rows: 30 })
  let output = ''
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  const ink = renderSync(node, {
    patchConsole: false,
    stderr: new PassThrough() as never,
    stdin: new PassThrough() as never,
    stdout: stdout as never
  })

  try {
    return output.replace(/^ +/gm, '')
  } finally {
    ink.unmount()
    ink.cleanup()
  }
}

it('renders the entire /btw answer even when live progress details are hidden', () => {
  patchUiState({ busy: true })
  turnController.recordMessageDelta({ text: 'Already displayed' })
  turnController.appendLiveRow(sideAnswer, vi.fn())

  const frame = paint(
    <StreamingAssistant
      cols={100}
      detailsMode="hidden"
      detailsModeCommandOverride={false}
      progress={{ showProgressArea: false }}
    />
  )

  expect(frame).toMatch(/Already displayed[\s\S]*\[btw "status\?"\] Still running\./)
  expect(frame).toContain(sideAnswer.text)
})

it('keeps the entire /btw answer visible in settled history', () => {
  patchUiState({ busy: true })
  turnController.recordMessageDelta({ text: 'Main answer.' })
  turnController.appendLiveRow(sideAnswer, vi.fn())
  const { finalMessages } = turnController.recordMessageComplete({ text: 'Main answer.' })

  const frame = paint(
    <>
      {finalMessages.map((msg, i) => (
        <MessageLine cols={100} key={i} msg={msg} t={DEFAULT_THEME} />
      ))}
    </>
  )

  expect(frame).toContain(sideAnswer.text)
})

it('keeps submitted rows when the failed turn discards unsealed output', () => {
  const app = mount()
  const command = '/btw keep this visible'

  try {
    patchUiState({ busy: true })
    turnController.recordMessageDelta({ text: 'unsealed text' })
    app.send(command)
    turnController.recordError('failed', app.appendMessage)

    expect(app.appendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'slash', text: command }))
    expect(getTurnState().streamSegments).toEqual([])
  } finally {
    app.close()
  }
})
