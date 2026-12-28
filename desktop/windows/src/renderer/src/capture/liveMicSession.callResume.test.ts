import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { TranscriptionCallbacks } from '../lib/transcriptionClient'

// Fork-only: the call-capture toggle (ours) meets the always-on resume after an outage
// (upstream). Toggling must not start a session the resume rules would have held back.

type Call = { source: string; cb: TranscriptionCallbacks; stop: ReturnType<typeof vi.fn> }
const calls: Call[] = []
const prefs = { callCaptureEnabled: false }
let onPrefs: ((p: typeof prefs) => void) | null = null

vi.mock('../lib/transcriptionClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/transcriptionClient')>()
  return {
    ...actual,
    startTranscription: vi.fn(async (source: string, cb: TranscriptionCallbacks) => {
      const stop = vi.fn()
      calls.push({ source, cb, stop })
      return { stop, finalize: vi.fn() }
    })
  }
})
vi.mock('../lib/liveConversation', () => ({
  isConversationBoundary: () => false,
  onFinalizeRequest: () => () => {}
}))
vi.mock('../lib/retentionRules', () => ({ transcriptWordCount: () => 0, spokenWordCount: () => 0 }))
vi.mock('../lib/voice/injectedTranscript', () => ({ isInjectedLineId: () => false }))
vi.mock('./liveStore', () => ({
  captureLiveStore: {
    reset: vi.fn(),
    setStatus: vi.fn(),
    appendLine: vi.fn(),
    saved: vi.fn(),
    getSegments: () => []
  }
}))
vi.mock('../lib/sync/conversationSync', () => ({ syncLocalConversation: vi.fn() }))
vi.mock('../lib/recordingRecovery', () => ({ trackRecordingRecovery: vi.fn() }))
vi.mock('../lib/preferences', () => ({
  getPreferences: () => prefs,
  onPreferencesChange: (cb: (p: typeof prefs) => void) => {
    onPrefs = cb
    return () => {
      onPrefs = null
    }
  }
}))
vi.mock('./callAudioStatus', () => ({ reportCallAudio: vi.fn() }))

import { holdLiveMicResume, startLiveMicSession } from './liveMicSession'
import { MAX_RECONNECT_ATTEMPTS, RESUME_INTERVAL_MS, RESUME_MIN_GAP_MS } from './liveRescue'

const latest = (): Call => calls[calls.length - 1]
const toggleCall = (on: boolean): void => {
  prefs.callCaptureEnabled = on
  onPrefs?.(prefs)
}
let ctrl: ReturnType<typeof startLiveMicSession>

/** Spend the reconnect budget; returns how many connects that took. */
async function outage(): Promise<number> {
  ctrl = startLiveMicSession(() => true)
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 0; i < MAX_RECONNECT_ATTEMPTS; i++) {
    latest().cb.onError(new Error('outage'))
    await vi.advanceTimersByTimeAsync(32_000)
  }
  latest().cb.onError(new Error('outage'))
  return calls.length
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0)
  calls.length = 0
  prefs.callCaptureEnabled = false
  vi.stubGlobal('window', { omi: {} })
})
afterEach(() => {
  ctrl.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('call capture toggled during an outage', () => {
  it('brings the next attempt forward, on the new source, after the minimum gap', async () => {
    const before = await outage()
    toggleCall(true)
    await vi.advanceTimersByTimeAsync(RESUME_MIN_GAP_MS - 1)
    expect(calls).toHaveLength(before)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toHaveLength(before + 1)
    expect(latest().source).toBe('call')
  })

  it('does not open a lane next to a meeting that owns the mic', async () => {
    const before = await outage()
    const release = holdLiveMicResume()
    toggleCall(true)
    await vi.advanceTimersByTimeAsync(3 * RESUME_INTERVAL_MS)
    expect(calls).toHaveLength(before)
    release()
    await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
    expect(calls).toHaveLength(before + 1)
    expect(latest().source).toBe('call')
  })

  it('a toggle while a resume attempt connects keeps it one a meeting can take over', async () => {
    const before = await outage()
    await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
    expect(calls).toHaveLength(before + 1)
    toggleCall(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(before + 2)
    const release = holdLiveMicResume()
    expect(latest().stop).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3 * RESUME_INTERVAL_MS)
    expect(calls).toHaveLength(before + 2)
    release()
  })
})
