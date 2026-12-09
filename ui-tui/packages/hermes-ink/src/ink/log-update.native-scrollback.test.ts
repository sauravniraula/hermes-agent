import { describe, expect, it } from 'vitest'

import type { Diff, Frame } from './frame.js'
import { LogUpdate } from './log-update.js'
import { CellWidth, CharPool, createScreen, HyperlinkPool, type Screen, setCellAt, StylePool } from './screen.js'

/**
 * Native (main-screen) TUI mode keeps the whole transcript in one Ink frame
 * and lets the terminal own scrollback. A row that changes HEIGHT after it
 * has scrolled off (e.g. an inline image whose async render resolves late)
 * shifts every row below it. Rows already in scrollback cannot be redrawn,
 * so without a repaint the terminal history silently loses or duplicates
 * transcript lines. These tests replay LogUpdate's patches through a tiny
 * scrollback-aware terminal and compare the full history with the frame.
 */

const stylePool = new StylePool()
const charPool = new CharPool()
const hyperlinkPool = new HyperlinkPool()

const W = 40
const VIEWPORT = 6

const screenOf = (lines: string[]): Screen => {
  const screen = createScreen(W, lines.length, stylePool, charPool, hyperlinkPool)

  lines.forEach((text, y) => {
    for (let x = 0; x < text.length; x++) {
      setCellAt(screen, x, y, { char: text[x]!, styleId: stylePool.none, width: CellWidth.Narrow, hyperlink: undefined })
    }
  })

  return screen
}

// Native mode parks the cursor on the row after the last content row.
const frameOf = (lines: string[]): Frame => ({
  screen: screenOf(lines),
  viewport: { width: W, height: VIEWPORT },
  cursor: { x: 0, y: lines.length, visible: true }
})

const emptyFrame = (): Frame => ({
  screen: screenOf([]),
  viewport: { width: W, height: VIEWPORT },
  cursor: { x: 0, y: 0, visible: true }
})

/** Minimal VT model: a visible screen plus scrollback, relative cursor ops only. */
class Terminal {
  lines: string[][] = [[]]
  top = 0 // index of the first visible line
  x = 0
  y = 0 // cursor row relative to `top`
  clears = 0

  private row(): string[] {
    while (this.lines.length <= this.top + this.y) {
      this.lines.push([])
    }

    return this.lines[this.top + this.y]!
  }

  private lineFeed() {
    if (this.y === VIEWPORT - 1) {
      this.top++
    } else {
      this.y++
    }

    this.row()
  }

  private eraseLine() {
    this.lines[this.top + this.y] = []
  }

  write(text: string) {
    // Styles, hyperlinks and other escape sequences don't move the cursor here.
    // eslint-disable-next-line no-control-regex
    const plain = text.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, '')

    for (const ch of plain) {
      if (ch === '\n') {
        this.lineFeed()
      } else if (ch === '\r') {
        this.x = 0
      } else {
        const row = this.row()

        while (row.length < this.x) {
          row.push(' ')
        }

        row[this.x] = ch
        this.x = Math.min(this.x + 1, W - 1)
      }
    }
  }

  apply(diff: Diff) {
    for (const patch of diff) {
      switch (patch.type) {
        case 'stdout':
          this.write(patch.content)

          break

        case 'carriageReturn':
          this.x = 0

          break

        case 'cursorTo':
          this.x = patch.col

          break

        case 'cursorMove':
          this.x = Math.max(0, this.x + patch.x)
          this.y = Math.max(0, Math.min(VIEWPORT - 1, this.y + patch.y))

          break

        case 'clear':
          // eraseLines(n): erase this line, then (n-1)× up + erase; ends at column 0.
          for (let i = 0; i < patch.count; i++) {
            this.eraseLine()

            if (i < patch.count - 1) {
              this.y = Math.max(0, this.y - 1)
            }
          }

          this.x = 0

          break

        case 'clearTerminal':
          this.clears++

          if (patch.preserveScrollback) {
            this.lines.length = this.top
            this.y = 0
          } else {
            this.lines = []
            this.top = 0
            this.y = 0
          }

          this.x = 0
          this.row()

          break

        default:
          break
      }
    }
  }

  /** Scrollback + screen, without the empty cursor row. */
  history(): string[] {
    const out = this.lines.map(row => row.join('').trimEnd())

    while (out.length && out[out.length - 1] === '') {
      out.pop()
    }

    return out
  }
}

const drive = (frames: string[][]) => {
  const term = new Terminal()
  const log = new LogUpdate({ isTTY: true, stylePool })
  let prev = emptyFrame()

  for (const lines of frames) {
    const next = frameOf(lines)
    term.apply(log.render(prev, next, false, false))
    prev = next
  }

  return term
}

const range = (label: string, n: number) => Array.from({ length: n }, (_, i) => `${label} ${i}`)

describe('LogUpdate native main-screen scrollback', () => {
  // Transcript: a tool row, (late) image rows under it, then a long answer.
  const before = [...range('tool', 3), ...range('answer', 14), 'composer']
  const image = range('IMG', 4)
  const withImage = [...range('tool', 3), ...image, ...range('answer', 14), 'composer']

  it('keeps every transcript row when rows above the screen grow (late inline image)', () => {
    const term = drive([before, withImage])

    expect(term.history()).toEqual(withImage)
  })

  it('keeps every transcript row when rows above the screen shrink', () => {
    const term = drive([withImage, before])

    expect(term.history()).toEqual(before)
  })

  it('still ignores in-place scrollback-only changes without repainting', () => {
    const ticked = ['tool 0 (2.0s)', ...before.slice(1)]
    const term = drive([before, ticked])

    expect(term.clears).toBe(0)
    // The stale scrollback row is acceptable; everything else lines up.
    expect(term.history().slice(1)).toEqual(ticked.slice(1))
  })

  it('does not repaint while a streaming answer grows at the bottom', () => {
    const growing = [...before.slice(0, -1), 'answer 14', 'answer 15', 'composer']
    const term = drive([before, growing])

    expect(term.clears).toBe(0)
    expect(term.history()).toEqual(growing)
  })
})
