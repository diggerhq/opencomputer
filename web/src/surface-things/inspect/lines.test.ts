import { describe, expect, it } from 'vitest'
import type { ApiEvent } from '@opencomputer/sdk/computer'
import {
  linesOf,
  openCalls,
  show,
  splitSecrets,
  toolsUsed,
  TOOL_JSON_MAX,
} from './lines'

const ev = (seq: number, type: string, data: unknown): ApiEvent =>
  ({
    id: `e${seq}`,
    seq,
    type,
    turnId: 'tn_1',
    data,
    createdAt: '2026-12-01T00:00:00Z',
  }) as unknown as ApiEvent

describe('show', () => {
  it('writes strings, text blocks, flat records and JSON', () => {
    expect(show('a\nb')).toBe('a\nb')
    expect(show([{ type: 'text', text: 'x' }])).toBe('x')
    expect(show({ command: 'ls' })).toBe('command: ls')
    expect(show({ a: { b: 1 } })).toBe('{\n  "a": {\n    "b": 1\n  }\n}')
  })
})

describe('linesOf', () => {
  it('draws a call with its full input and output, and says what the server clipped', () => {
    const lines = linesOf(
      [
        ev(1, 'tool.started', {
          callId: 'c1',
          toolName: 'Bash',
          title: 'ls',
          input: { command: 'ls' },
          inputTruncated: true,
        }),
        ev(2, 'tool.completed', {
          callId: 'c1',
          toolName: 'Bash',
          output: 'a\nb',
          durationMs: 1500,
        }),
      ],
      new Set(),
    )
    expect(lines.map((l) => [l.kind, l.text, l.body])).toEqual([
      ['call', '● Bash(ls)', 'command: ls'],
      ['out', '⎿ Bash done', 'a\nb'],
    ])
    expect(lines[0].meta).toContain('input clipped by the server')
    expect(lines[1].meta).toBe('c1 · 1.5s')
    expect(lines.map((l) => l.callId)).toEqual(['c1', 'c1'])
  })

  it('keeps thinking, marks lost bodies, and shows unknown events raw', () => {
    const lines = linesOf(
      [
        ev(1, 'reasoning.completed', { text: 'hmm' }),
        ev(2, 'message.completed', null),
        ev(3, 'runner.something', { x: 1 }),
      ],
      new Set([2]),
    )
    expect(lines.map((l) => l.kind)).toEqual(['think', 'gap', 'dim'])
    expect(lines[0].body).toBe('hmm')
    expect(lines[2]).toMatchObject({ text: '· runner.something', body: 'x: 1' })
  })
})

describe('what the server cut or hid', () => {
  it('draws a failure from its message, and says when the message was cut', () => {
    const [short, cut] = linesOf(
      [
        ev(1, 'tool.failed', {
          callId: 'a',
          toolName: 'Bash',
          message: 'exit 1',
          settledBy: null,
        }),
        ev(2, 'tool.failed', {
          callId: 'b',
          toolName: 'Bash',
          message: 'x'.repeat(TOOL_JSON_MAX),
          settledBy: 'turn.failed',
        }),
      ],
      new Set(),
    )
    expect(short).toMatchObject({ kind: 'err', body: 'exit 1', meta: 'a' })
    expect(cut.meta).toBe(
      'b · settled by turn.failed · message clipped by the server at 64 KiB',
    )
  })

  it('names the redacted secrets, and marks redacted thinking', () => {
    const [failed, think] = linesOf(
      [
        ev(1, 'tool.failed', {
          callId: 'a',
          toolName: 'Bash',
          message: 'token [secret:NPM_TOKEN] and [secret:GH]',
        }),
        ev(2, 'reasoning.completed', {
          text: '',
          redacted: true,
          durationMs: null,
        }),
      ],
      new Set(),
    )
    expect(failed.secrets).toEqual(['NPM_TOKEN', 'GH'])
    expect(think.meta).toBe('redacted by the model: not readable')
    expect(splitSecrets('a [secret:X] b')).toEqual([
      { text: 'a ', secret: false },
      { text: '[secret:X]', secret: true },
      { text: ' b', secret: false },
    ])
  })

  it("makes an event's lines once", () => {
    const e = ev(1, 'message.completed', { text: 'hi' })
    expect(linesOf([e], new Set())[0]).toBe(linesOf([e], new Set())[0])
    expect(linesOf([e], new Set([1]))[0].kind).toBe('gap')
  })
})

describe('openCalls and toolsUsed', () => {
  it('finds what is still running and counts the tools', () => {
    const events = [
      ev(1, 'tool.started', { callId: 'a', toolName: 'Bash' }),
      ev(2, 'tool.started', { callId: 'b', toolName: 'Read' }),
      ev(3, 'tool.completed', { callId: 'a', toolName: 'Bash' }),
      ev(4, 'tool.started', { callId: 'c', toolName: 'Bash' }),
    ]
    expect(openCalls(events).map((e) => e.seq)).toEqual([2, 4])
    expect(toolsUsed(events)).toEqual([
      ['Bash', 2],
      ['Read', 1],
    ])
  })
})
