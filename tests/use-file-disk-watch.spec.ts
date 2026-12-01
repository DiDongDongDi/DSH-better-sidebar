/**
 * The open-file disk watch: one socket on the parent directory, stale frames
 * forwarded with the entry names the host reported, refusals ignored.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { diskEventTargetsFile, parentDirectory, useFileDiskWatch } from '../src/client/use-file-disk-watch.ts'
import { setupReactAct } from './test-utils.ts'

setupReactAct()

class FakeSocket {
  static instances: FakeSocket[] = []
  static readonly OPEN = 1
  url: string
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  closed = false

  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }

  send(frame: string): void { this.sent.push(frame) }
  close(): void { this.closed = true }
  open(): void { this.readyState = FakeSocket.OPEN; this.onopen?.() }
  frame(payload: unknown): void { this.onmessage?.({ data: JSON.stringify(payload) }) }
}

function Probe(props: { directory: string | undefined; visible: boolean; onChange: (names: readonly string[] | undefined) => void }): ReactNode {
  useFileDiskWatch({
    sessionId: 's1',
    directory: props.directory,
    visible: props.visible,
    onChange: props.onChange,
  })
  return null
}

beforeEach(() => {
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('file disk watch helpers', () => {
  it('takes the parent directory and matches the open file name', () => {
    expect(parentDirectory('/tmp/proj/a.ts')).toBe('/tmp/proj')
    expect(parentDirectory('/a.ts')).toBe('/')
    expect(diskEventTargetsFile(['a.ts'], '/tmp/proj/a.ts')).toBe(true)
    expect(diskEventTargetsFile(['A.TS'], '/tmp/proj/a.ts')).toBe(true)
    expect(diskEventTargetsFile(['b.ts'], '/tmp/proj/a.ts')).toBe(false)
    expect(diskEventTargetsFile(undefined, '/tmp/proj/a.ts')).toBe(true)
    expect(diskEventTargetsFile([], '/tmp/proj/a.ts')).toBe(true)
  })
})

describe('useFileDiskWatch', () => {
  it('watches the parent and forwards a named stale frame', () => {
    const onChange = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(Probe, { directory: '/tmp/proj', visible: true, onChange }))
    })
    const socket = FakeSocket.instances[0]
    expect(socket).toBeDefined()
    expect(socket!.url).toContain('/sidebar/ws/fs-watch')
    act(() => { socket!.open() })
    expect(JSON.parse(socket!.sent[0]!)).toEqual({ op: 'watch', path: '/tmp/proj' })
    act(() => { socket!.frame({ dir: '/tmp/proj', names: ['a.ts'] }) })
    expect(onChange).toHaveBeenCalledWith(['a.ts'])
    act(() => { socket!.frame({ dir: '/tmp/proj', ok: false }) })
    expect(onChange).toHaveBeenCalledTimes(1)
    act(() => { root.unmount() })
    expect(socket!.closed).toBe(true)
    container.remove()
  })

  it('opens no socket while parked or without a directory', () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(Probe, { directory: '/tmp/proj', visible: false, onChange: () => {} }))
    })
    expect(FakeSocket.instances).toHaveLength(0)
    act(() => {
      root.render(createElement(Probe, { directory: undefined, visible: true, onChange: () => {} }))
    })
    expect(FakeSocket.instances).toHaveLength(0)
    act(() => { root.unmount() })
    container.remove()
  })
})
