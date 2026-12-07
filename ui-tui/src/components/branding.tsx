import { Box, Text, useStdout } from '@hermes/ink'
import type { SessionInfo } from '@hermes/shared/gateway-types'
import { type ReactNode, useEffect, useState } from 'react'
import unicodeSpinners from 'unicode-animations'

import { useT } from '../i18n/useT.js'
import { flat } from '../lib/text.js'
import type { Theme } from '../theme.js'
import type { PanelSection } from '../types.js'

const LOADER_TICK_MS = 120

function InlineLoader({ label, t }: { label: string; t: Theme }) {
  const [tick, setTick] = useState(0)
  const spinner = unicodeSpinners.braille
  const frame = spinner.frames[tick % spinner.frames.length] ?? '⠋'

  useEffect(() => {
    const id = setInterval(() => setTick(n => n + 1), Math.max(LOADER_TICK_MS, spinner.interval))

    return () => clearInterval(id)
  }, [spinner.interval])

  return (
    <Text color={t.color.muted} wrap="truncate">
      <Text color={t.color.accent}>{frame}</Text> {label}
    </Text>
  )
}

// ── SessionPanel ─────────────────────────────────────────────────────
//
// Plain startup card: model, working dir, session, then what the model sees up front — every
// enabled toolset marked eager (schemas sent) / deferred (behind tool_search), whether the deferred
// catalog and the skills index are listed in the prompt, pinned skills, and MCP servers. No art.

const LABEL_W = 10
// Border (2) + paddingX (2 × 2). The card also keeps 2 columns clear of the terminal edge: a row that
// ends exactly at the last column trips pending-wrap and loses the right border.
const CHROME_W = 6
const EDGE_MARGIN = 2
const CHIP_GAP = 2
// Inner width from which the card splits into three side-by-side columns (session · toolsets ·
// prompt) instead of stacking, so a wide terminal's card is filled rather than left-heavy.
const WIDE_FROM = 120
const COL_GAP = 3
const MARK_EAGER = '●'
const MARK_PARTIAL = '◐'
const MARK_DEFERRED = '○'

interface ToolsetRow {
  eager: number
  name: string
  tools: number
}

/** Toolset rows from the prompt inventory, else (older gateways) the visible tools — all eager. */
const toolsetRows = (info: SessionInfo): ToolsetRow[] => {
  const inv = info.prompt_inventory

  if (inv?.toolsets?.length) {
    return inv.toolsets.map(r => ({ eager: r.eager ?? 0, name: r.name ?? '', tools: r.tools ?? 0 }))
  }

  return Object.entries(info.tools ?? {})
    .filter(([name]) => name !== 'other')
    .map(([name, names]) => ({ eager: names.length, name, tools: names.length }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

const markOf = (r: ToolsetRow) => (r.eager >= r.tools ? MARK_EAGER : r.eager > 0 ? MARK_PARTIAL : MARK_DEFERRED)
const countOf = (r: ToolsetRow) => (r.eager > 0 && r.eager < r.tools ? `${r.eager}/${r.tools}` : String(r.tools))
const chipText = (r: ToolsetRow) => `${markOf(r)} ${r.name} ${countOf(r)}`

/** Greedy-pack chips into lines of at most `width` columns; a chip never splits across lines. */
export const packChips = (chips: ToolsetRow[], width: number): ToolsetRow[][] => {
  const lines: ToolsetRow[][] = []
  let line: ToolsetRow[] = []
  let used = 0

  for (const chip of chips) {
    const w = [...chipText(chip)].length
    const need = line.length ? used + CHIP_GAP + w : w

    if (line.length && need > width) {
      lines.push(line)
      line = [chip]
      used = w
    } else {
      line.push(chip)
      used = need
    }
  }

  if (line.length) {
    lines.push(line)
  }

  return lines
}

export function SessionPanel({ info, maxWidth, sid, t }: SessionPanelProps) {
  const T = useT().chatBits.branding
  const term = useStdout().stdout?.columns ?? 100
  // The layout's width wins: useStdout's columns can be stale or missing (falls back to 100), and taking
  // the min with it capped the card to a left section on wide terminals.
  const cardW = Math.max(24, (maxWidth ?? term) - EDGE_MARGIN)
  const innerW = cardW - CHROME_W
  const wide = innerW >= WIDE_FROM
  // Three equal columns; the toolsets column absorbs the remainder.
  const colW = Math.floor((innerW - 2 * COL_GAP) / 3)
  const toolsetsColW = innerW - 2 * COL_GAP - 2 * colW
  const inv = info.prompt_inventory ?? null

  const rows = toolsetRows(info)
  const ordered = [...rows.filter(r => r.eager > 0), ...rows.filter(r => r.eager === 0)]
  // Stacked: chips sit indented 2 under the card; wide: they fill their own column.
  const chipLines = packChips(ordered, Math.max(8, wide ? toolsetsColW : innerW - 2))
  const toolsTotal = flat(info.tools ?? {}).length
  const toolsLoading = Boolean(info.lazy) && rows.length === 0

  const skills = info.skills ?? {}
  const skillsTotal = flat(skills).length
  const skillsCats = Object.keys(skills).length
  const skillsLoading = Boolean(info.lazy) && skillsTotal === 0
  const pinned = inv?.skills_pinned ?? []

  // MCP headline counts *connected* servers (matches the classic CLI banner).
  const mcpServers = info.mcp_servers ?? []
  const mcpConnected = mcpServers.filter(s => s.connected).length

  const yesNo = (listed: boolean) => (listed ? T.listedInPrompt : T.notListedInPrompt)

  // Label column + value column: a long value wraps under itself, never under the label or off the card.
  const field = (name: string, value: ReactNode) => (
    <Box flexDirection="row">
      <Box flexShrink={0} width={LABEL_W}>
        <Text color={t.color.label}>{name}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        {value}
      </Box>
    </Box>
  )

  const muted = (text: string) => (
    <Text color={t.color.muted} wrap="wrap">
      {text}
    </Text>
  )

  const toolsSummary = inv
    ? [
        T.eagerTools(inv.eager_tools ?? 0),
        T.deferredTools(inv.deferred_tools ?? 0),
        ...((inv.deferred_tools ?? 0) > 0 ? [`${T.deferredCatalog} ${yesNo(Boolean(inv.deferred_listed))}`] : [])
      ].join(' · ')
    : T.toolsSummary(toolsTotal)

  const skillsSummary = [
    skillsCats ? `${T.skillsSummary(skillsTotal)} ${T.inCategoriesOther(skillsCats)}` : T.skillsSummary(skillsTotal),
    ...(inv ? [`${T.skillsIndex} ${yesNo(Boolean(inv.skills_listed))}`] : []),
    ...(pinned.length ? [T.pinned(pinned.join(', '))] : [])
  ].join(' · ')

  const mcpStatus = (s: (typeof mcpServers)[number]) =>
    s.connected || s.status === 'lazy'
      ? String(s.tools ?? 0)
      : s.disabled || s.status === 'disabled'
        ? T.disabled
        : s.status === 'connecting'
          ? T.connecting
          : s.status === 'configured'
            ? T.configured
            : T.failed

  // A non-breaking space keeps each server's name and count on one line when the row wraps.
  const mcpSummary = [
    mcpServers.map(s => `${s.name}\u00a0${mcpStatus(s)}`).join(' · '),
    ...(mcpConnected ? [`(${T.mcpSummary(mcpConnected)} ${T.connected})`] : [])
  ].join(' ')

  const identity = (
    <Box flexDirection="column">
      <Text bold color={t.color.primary} wrap="truncate-end">
        {t.brand.name}
        {info.version ? ` v${info.version}` : ''}
        {info.release_date ? ` (${info.release_date})` : ''}
      </Text>
      {field(
        T.modelLabel,
        <Text wrap="truncate-end">
          <Text color={t.color.accent}>{(info.model ?? '').split('/').pop()}</Text>
          {info.provider ? <Text color={t.color.muted}>{` · ${info.provider}`}</Text> : null}
        </Text>
      )}
      {field(
        T.dirLabel,
        <Text color={t.color.text} wrap="truncate-start">
          {info.cwd || process.cwd()}
        </Text>
      )}
      {sid
        ? field(
            T.sessionRowLabel,
            <Text color={t.color.sessionBorder} wrap="truncate-end">
              {sid}
            </Text>
          )
        : null}
    </Box>
  )

  const toolsets = (
    <Box flexDirection="column">
      {field(
        T.toolsetsLabel,
        muted(`${rows.length} · ${MARK_EAGER} ${T.eager}  ${MARK_PARTIAL} ${T.partial}  ${MARK_DEFERRED} ${T.deferred}`)
      )}
      <Box flexDirection="column" paddingLeft={wide ? 0 : 2}>
        {toolsLoading ? (
          <InlineLoader label={T.loadingTools} t={t} />
        ) : (
          // Eager first so what the model holds directly leads; lines are pre-packed to the width.
          chipLines.map((line, li) => (
            <Text key={li} wrap="truncate-end">
              {line.map((r, i) => {
                const eager = r.eager > 0

                return (
                  <Text key={r.name}>
                    {i > 0 ? ' '.repeat(CHIP_GAP) : ''}
                    <Text color={eager ? t.color.accent : t.color.muted}>{markOf(r)} </Text>
                    <Text color={eager ? t.color.text : t.color.muted}>{r.name}</Text>
                    <Text color={t.color.muted}> {countOf(r)}</Text>
                  </Text>
                )
              })}
            </Text>
          ))
        )}
      </Box>
    </Box>
  )

  const prompt = (
    <Box flexDirection="column">
      {field(T.toolsLabel, muted(toolsLoading ? '…' : toolsSummary))}
      {field(T.skillsLabel, skillsLoading ? <InlineLoader label={T.scanningSkills} t={t} /> : muted(skillsSummary))}
      {mcpServers.length > 0 ? field(T.mcpLabel, muted(mcpSummary)) : null}
    </Box>
  )

  return (
    <Box
      borderColor={t.color.border}
      borderStyle="round"
      flexDirection="column"
      marginBottom={1}
      paddingX={2}
      paddingY={0}
      width={cardW}
    >
      {wide ? (
        <Box flexDirection="row">
          <Box flexShrink={0} marginRight={COL_GAP} width={colW}>
            {identity}
          </Box>
          <Box flexShrink={0} marginRight={COL_GAP} width={toolsetsColW}>
            {toolsets}
          </Box>
          <Box flexShrink={0} width={colW}>
            {prompt}
          </Box>
        </Box>
      ) : (
        <>
          {identity}
          <Box flexDirection="column" marginTop={1}>
            {toolsets}
            {prompt}
          </Box>
        </>
      )}

      <Box marginTop={1}>
        <Text color={t.color.muted}>{T.helpHint}</Text>
      </Box>

      {typeof info.update_behind === 'number' && info.update_behind > 0 && (
        <Text bold color={t.color.warn} wrap="wrap">
          {info.update_behind === 1 ? T.commitsBehindOne(info.update_behind) : T.commitsBehindOther(info.update_behind)}
          <Text bold={false} color={t.color.warn} dimColor>
            {T.runPrefix}
          </Text>
          <Text bold color={t.color.warn}>
            {info.update_command || 'hermes update'}
          </Text>
          <Text bold={false} color={t.color.warn} dimColor>
            {T.toUpdate}
          </Text>
        </Text>
      )}

      {info.install_warning && (
        <Text bold color={t.color.warn} wrap="wrap">
          ! {info.install_warning}
        </Text>
      )}
    </Box>
  )
}

export function Panel({ sections, t, title }: PanelProps) {
  return (
    <Box borderColor={t.color.border} borderStyle="round" flexDirection="column" paddingX={2} paddingY={1}>
      <Box justifyContent="center" marginBottom={1}>
        <Text bold color={t.color.primary}>
          {title}
        </Text>
      </Box>

      {sections.map((sec, si) => (
        <Box flexDirection="column" key={si} marginTop={si > 0 ? 1 : 0}>
          {sec.title && (
            <Text bold color={t.color.accent}>
              {sec.title}
            </Text>
          )}

          {sec.rows?.map(([k, v], ri) => (
            <Text key={ri} wrap="truncate">
              <Text color={t.color.muted}>{k.padEnd(20)}</Text>
              <Text color={t.color.text}>{v}</Text>
            </Text>
          ))}

          {sec.items?.map((item, ii) => (
            <Text color={t.color.text} key={ii} wrap="truncate">
              {item}
            </Text>
          ))}

          {sec.text && <Text color={t.color.muted}>{sec.text}</Text>}
        </Box>
      ))}
    </Box>
  )
}

interface PanelProps {
  sections: PanelSection[]
  t: Theme
  title: string
}

interface SessionPanelProps {
  info: SessionInfo
  maxWidth?: number
  sid?: string | null
  t: Theme
}
