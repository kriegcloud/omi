import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// 'call' sessions across a /v4/listen outage: the reconnect buffer must keep each
// two-channel frame's channel id, drain both lanes, and count audio in the speaker
// timeline once, however often a frame is requeued.

const h = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    static instances: FakeWebSocket[] = []
    readyState = FakeWebSocket.CONNECTING
    binaryType = ''
    bufferedAmount = 0
    sent: Buffer[] = []
    stalled = false
    private listeners = new Map<string, Listener[]>()
    constructor() {
      FakeWebSocket.instances.push(this)
    }
    on(ev: string, fn: Listener): void {
      this.listeners.set(ev, [...(this.listeners.get(ev) ?? []), fn])
    }
    private fire(ev: string, ...args: unknown[]): void {
      for (const fn of this.listeners.get(ev) ?? []) fn(...args)
    }
    send(data: Buffer, cb?: (err?: Error) => void): void {
      if (this.stalled) return
      this.sent.push(data)
      cb?.()
    }
    close(): void {
      this.readyState = FakeWebSocket.CLOSED
    }
    terminate(): void {
      this.drop()
    }
    open(): void {
      this.readyState = FakeWebSocket.OPEN
      this.fire('open')
    }
    ping(): void {
      if (this.readyState === FakeWebSocket.OPEN) this.fire('message', 'ping', false)
    }
    drop(): void {
      this.readyState = FakeWebSocket.CLOSED
      this.fire('close', 1006, Buffer.from(''))
    }
  }
  return {
    FakeWebSocket,
    ipc: new Map<string, (...args: unknown[]) => unknown>(),
    messages: [] as { kind: string }[],
    channels: 1 as 1 | 2
  }
})

vi.mock('ws', () => ({ default: h.FakeWebSocket }))
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  ipcMain: {
    handle: (ch: string, fn: (...args: unknown[]) => void) => h.ipc.set(ch, fn),
    on: (ch: string, fn: (...args: unknown[]) => void) => h.ipc.set(ch, fn)
  },
  webContents: {
    fromId: () => ({
      isDestroyed: () => false,
      send: (_ch: string, msg: { kind: string }) => h.messages.push(msg)
    })
  }
}))
vi.mock('../observability/fallback', () => ({ recordFallback: vi.fn() }))
vi.mock('../../shared/types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/types')>()),
  listenChannelCount: () => h.channels
}))

import { LISTEN_CALL_CHANNEL, type ListenCallChannel } from '../../shared/types'
import { registerOmiListenHandlers } from './omiListen'
import { SpeakerTimeline } from './speakerTimeline'

type Ws = InstanceType<typeof h.FakeWebSocket>
const ID = 'call'
const CHUNK_BYTES = 3200 // 100ms
const sender = { id: 1, once: vi.fn() }
const LANES = [LISTEN_CALL_CHANNEL.mic, LISTEN_CALL_CHANNEL.system]

function connect(): Ws {
  h.ipc.get('omi-listen:start')!(
    { sender },
    { sessionId: ID, token: 't', language: 'en', source: 'call', mode: 'conversation' }
  )
  return h.FakeWebSocket.instances.at(-1)!
}

let next = 0
function capture(seconds: number, lanes: (ListenCallChannel | undefined)[]): void {
  for (let i = 0; i < seconds * 10; i++) {
    if (i % 10 === 0) h.FakeWebSocket.instances.at(-1)!.ping()
    for (const lane of lanes) {
      const pcm = new ArrayBuffer(CHUNK_BYTES)
      new DataView(pcm).setUint32(0, next)
      h.ipc.get('omi-listen:feed')!({ sender }, ID, pcm, lane)
    }
    next++
    vi.advanceTimersByTime(100)
  }
}
const range = (to: number): number[] => Array.from({ length: to }, (_, i) => i)

beforeAll(() => registerOmiListenHandlers(() => true))
beforeEach(() => {
  vi.useFakeTimers()
  next = 0
  h.messages.length = 0
})
afterEach(() => {
  h.ipc.get('omi-listen:stop')!({ sender }, ID)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('call audio across an outage', () => {
  it('two channels: every replayed frame keeps its channel id and the replay catches up', () => {
    h.channels = 2
    const first = connect()
    first.open()
    first.drop()
    capture(60, LANES)
    const second = connect()
    second.open()
    capture(65, LANES)
    for (const lane of LANES) {
      const heard = second.sent
        .filter((b) => b.byteLength === CHUNK_BYTES + 1 && b[0] === lane)
        .map((b) => b.readUInt32BE(1))
      expect(heard).toEqual(range(next))
    }
    expect(h.messages.filter((m) => m.kind === 'replayed')).toEqual([
      expect.objectContaining({ droppedSeconds: 0 })
    ])
  })

  it('two channels: an idle socket without a text grant sends mic-prefixed silence', () => {
    h.channels = 2
    const ws = connect()
    ws.open()
    ws.ping()
    vi.advanceTimersByTime(30_000)
    expect(ws.sent).toEqual([Buffer.from([LISTEN_CALL_CHANNEL.mic, ...new Uint8Array(320)])])
  })

  it('one channel: the speaker timeline counts requeued and replayed audio once', () => {
    h.channels = 1
    const noteFed = vi.spyOn(SpeakerTimeline.prototype, 'noteFed')
    const first = connect()
    first.open()
    capture(1, [undefined])
    first.stalled = true
    capture(1, [undefined])
    first.drop()
    capture(10, [undefined])
    connect().open()
    capture(20, [undefined])
    const samples = noteFed.mock.calls.reduce((sum, [n]) => sum + n, 0)
    expect(samples).toBe((next * CHUNK_BYTES) / 2)
  })
})
