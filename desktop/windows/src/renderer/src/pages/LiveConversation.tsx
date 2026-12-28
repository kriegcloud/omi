import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Loader2, Check, TriangleAlert } from 'lucide-react'
import { PageHeader } from '../components/layout/PageHeader'
import {
  callAudioWarning,
  liveConversation,
  liveStatusLabel,
  requestFinalize,
  type LiveStatus
} from '../lib/liveConversation'
import { isQuotaExhaustedMessage } from '../lib/transcriptionClient'
import { LiveNotesPanel } from '../components/recording/LiveNotesPanel'
import type { TranscriptLine } from '../../../shared/types'

const CALL_AUDIO_FALLBACK_DETAIL = 'Call audio is not being recorded; only your microphone is.'

// Live in-progress transcript of the mic capture (the "New" view). It does not
// control segmentation — the backend decides when the conversation ends, at which
// point it appears (titled) in the Conversations list and this view clears.
//
// Session ownership: the mic session runs in the capture window. This view just
// reads the mirrored store (kept in sync by LiveMirrorHost). Opening it sends a
// 'live-view' active command so the capture window's ContinuousSessionHost starts
// a one-off session when continuousRecording is OFF (when it's ON, the always-on
// session is already running and the refcount is a no-op).
export function LiveConversation(): React.JSX.Element {
  const navigate = useNavigate()
  const [segments, setSegments] = useState<TranscriptLine[]>(liveConversation.getSegments())
  const [status, setStatus] = useState<LiveStatus>(liveConversation.getStatus())
  const [errorMsg, setErrorMsg] = useState<string | null>(liveConversation.getError())
  const [saved, setSaved] = useState<boolean>(liveConversation.isSaved())
  const [topic, setTopic] = useState(liveConversation.getSavedTopic())
  const [callAudio, setCallAudio] = useState(liveConversation.getCallAudio())
  const warning = status === 'live' ? callAudioWarning(callAudio) : null

  useEffect(() => {
    return liveConversation.subscribe(() => {
      setSegments([...liveConversation.getSegments()])
      setStatus(liveConversation.getStatus())
      setErrorMsg(liveConversation.getError())
      setSaved(liveConversation.isSaved())
      setTopic(liveConversation.getSavedTopic())
      setCallAudio(liveConversation.getCallAudio())
    })
  }, [])

  // Tell the capture window a live view is open so it runs a session even when
  // continuousRecording is off (refcounted there). Re-issue if the capture window
  // restarts while we're mounted.
  useEffect(() => {
    window.omi?.captureCommand?.({ type: 'live-view', active: true })
    const unsubRestart = window.omi?.onCaptureEvent?.((ev) => {
      if (ev.type === 'capture-window-restarted') {
        window.omi?.captureCommand?.({ type: 'live-view', active: true })
      }
    })
    return () => {
      unsubRestart?.()
      window.omi?.captureCommand?.({ type: 'live-view', active: false })
    }
  }, [])

  const limitReached = status === 'error' && !!errorMsg && isQuotaExhaustedMessage(errorMsg)
  const label = limitReached ? 'Monthly limit reached' : liveStatusLabel(status, callAudio)

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={saved ? topic.title || 'Conversation' : 'Live conversation'}
        titleSlot={
          saved ? (
            <h1 className="truncate font-display text-2xl font-bold tracking-tight text-white">
              {topic.emoji && <span className="mr-1.5">{topic.emoji}</span>}
              {topic.title || <span className="italic text-white/45">loading…</span>}
            </h1>
          ) : undefined
        }
        subtitle={label}
        onBack={() => navigate('/conversations')}
        actions={
          <div className="flex items-center gap-2">
            <button
              onClick={() => requestFinalize()}
              disabled={segments.length === 0 || saved}
              className="btn-record flex items-center gap-2 disabled:opacity-40"
              title="Finalize this conversation now instead of waiting for the silence boundary"
            >
              <Check className="h-4 w-4" />
              Save now
            </button>
            <span
              className={`badge flex items-center gap-1.5 ${warning ? 'border-warning/40 text-white/85' : ''}`}
            >
              {warning ? (
                <TriangleAlert className="h-3 w-3 text-amber-400" strokeWidth={1.9} />
              ) : (
                <Loader2 className={`h-3 w-3 ${status === 'live' ? 'animate-spin' : ''}`} />
              )}
              {label}
            </span>
          </div>
        }
      />
      {/* Two-column split (mirrors Mac's expanded-transcript view): live
          transcript LEFT, LiveNotes panel RIGHT. Stacks on narrow widths. */}
      <div className="flex-1 overflow-hidden px-6 py-6 lg:px-10 lg:py-8">
        <div className="mx-auto flex h-full max-w-6xl flex-col gap-4 lg:flex-row">
          <div className="surface-card flex min-w-0 flex-1 flex-col p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="section-label">Transcript</h2>
            </div>
            {warning && (
              <p
                role="status"
                className="mb-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-sm leading-relaxed text-white/85"
              >
                <TriangleAlert
                  className="mt-0.5 h-4 w-4 shrink-0 text-amber-400"
                  strokeWidth={1.9}
                />
                <span>{warning.detail ?? CALL_AUDIO_FALLBACK_DETAIL}</span>
              </p>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {segments.length > 0 ? (
                <ul className="space-y-4">
                  {segments.map((s, i) => (
                    <li key={s.id ?? i} className="flex gap-3 animate-fade-in">
                      <span className="shrink-0 self-start rounded-full border border-white/15 bg-white/5 px-2.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-white/75">
                        {s.speaker || 'speaker'}
                      </span>
                      <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm leading-relaxed text-white/85">
                        {s.text}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-white/45">
                  {limitReached
                    ? "You've hit your monthly limit, so Omi stopped listening. Upgrade to make sure your new recordings aren't lost."
                    : status === 'error'
                      ? `Couldn't start listening: ${errorMsg || 'unknown error'}. If this is a permission issue, allow the mic in Windows Settings → Privacy → Microphone; otherwise it'll retry automatically.`
                      : 'Listening… start speaking and your words will appear here. The finished conversation will show up in your list automatically.'}
                </p>
              )}
            </div>
          </div>
          <div className="lg:w-[22rem] lg:shrink-0">
            <LiveNotesPanel />
          </div>
        </div>
      </div>
    </div>
  )
}
