import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Download, Loader2, Share2, X } from 'lucide-react'
import { useLiveGlass } from '../hooks/useLiveGlass'
import { useUi } from '../store/ui'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { cx } from './common'
import {
  drawLyricCard,
  ensureCardFonts,
  loadCardImage,
  schemeFor
} from '../lib/lyricCard'
import type { LyricClip } from '../lib/lyricClip'
import { LyricClipPanel, type ClipKind } from './LyricClipPanel'
import { useOverlay } from '../hooks/useOverlay'
import { exportCard } from '../lib/cardExport'
import { storyColorsOf } from '../lib/cardColors'
import { InstagramStoryButton } from './InstagramStoryButton'
import type { ImageIntent } from '../platform'
import { useT } from '../i18n'

type Kind = 'image' | ClipKind
const KINDS: Kind[] = ['image', 'video', 'audio']

export interface LyricCardProps {
  title: string
  artist: string
  /** Selected lyric lines, in reading order (1–10). */
  lines: string[]
  coverUrl?: string
  /** Offers the same lines as a video and as audio too. `clip` is null when the lyrics have no times. */
  song?: { trackId: string; clip: LyricClip | null }
  onClose: () => void
}

/**
 * Modal that turns selected lyric lines into a shareable image. A single canvas
 * is drawn at 1080px and shown scaled-down as a live preview; the same canvas is
 * the export source. Album art is loaded with CORS and drawn best-effort — if it
 * can't be used the card falls back to gradient-only so export always works.
 */
export function LyricCard({ title, artist, lines, coverUrl, song, onClose }: LyricCardProps): ReactNode {
  const tr = useT()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const coverRef = useRef<HTMLImageElement | null>(null)
  const [coverVersion, setCoverVersion] = useState(0)
  const [busy, setBusy] = useState(false)
  const [kind, setKind] = useState<Kind>('image')
  const [closing, setClosing] = useState(false)
  const sheetRef = useRef<HTMLDivElement>(null)
  const toast = useUi((s) => s.toast)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))

  // Plays the exit animation, then unmounts. Instant when motion is reduced.
  const requestClose = useCallback((): void => {
    if (reduced) {
      onClose()
      return
    }
    setClosing((c) => {
      if (!c) window.setTimeout(onClose, 160)
      return true
    })
  }, [reduced, onClose])
  useOverlay(requestClose)

  // Load the album art once (best-effort; null on CORS failure).
  useEffect(() => {
    let alive = true
    void loadCardImage(coverUrl).then((img) => {
      if (!alive) return
      coverRef.current = img
      setCoverVersion((v) => v + 1)
    })
    return () => {
      alive = false
    }
  }, [coverUrl])

  // Draw / redraw whenever the lines or cover change.
  useEffect(() => {
    let alive = true
    void ensureCardFonts().then(() => {
      const canvas = canvasRef.current
      if (!alive || !canvas) return
      drawLyricCard(canvas, { title, artist, lines }, coverRef.current)
    })
    return () => {
      alive = false
    }
  }, [title, artist, lines, coverVersion, kind])

  // Esc closes; also keep global player shortcuts from firing behind the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      e.stopPropagation()
      if (e.key === 'Escape') {
        e.preventDefault()
        requestClose()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [requestClose])

  const run = async (intent: ImageIntent): Promise<void> => {
    const canvas = canvasRef.current
    if (!canvas) return
    setBusy(true)
    try {
      const result = await exportCard(
        canvas,
        () => drawLyricCard(canvas, { title, artist, lines }, null),
        'nocturne-lyrics.png',
        intent,
        { title, text: artist ? `${title} — ${artist}` : title }
      )
      if (result === 'saved') toast(tr('card.saved'))
      else if (result === 'copied') toast(tr('card.copied'))
    } catch {
      toast(intent === 'share' ? tr('card.shareFailed') : tr('card.imageFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  useLiveGlass(sheetRef)

  return createPortal(
    <div
      className={cx(
        'g-scrim fixed inset-0 z-[120] flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4',
        !reduced && (closing ? 'overlay-fade-out' : 'overlay-fade')
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose()
      }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr('card.lyricsDialog')}
        className={cx(
          'g-pop g-sheet flex max-h-[94dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-line bg-ink-850 pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-black/70 sm:max-w-md sm:rounded-2xl sm:pb-0',
          !reduced && (closing ? 'modal-pop-out' : 'modal-pop')
        )}
      >
        <div className="flex items-center justify-between gap-4 px-5 pt-5 pb-1">
          <h2 className="text-lg font-bold tracking-tight">{tr('card.lyricsTitle')}</h2>
          <button
            type="button"
            aria-label={tr('card.close')}
            onClick={requestClose}
            className="-mt-1 -mr-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-white/8 hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {song && (
          <div role="radiogroup" aria-label={tr('clip.kind')} className="g-seg mx-5 mt-3 flex gap-1 rounded-full bg-white/8 p-1">
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => setKind(k)}
                className={cx('flex-1 rounded-full px-3 py-2 text-sm font-semibold', kind === k ? 'bg-white/15 text-fg' : 'text-fg-muted')}
              >
                {tr(`clip.${k}`)}
              </button>
            ))}
          </div>
        )}

        {song && kind !== 'image' ? (
          <LyricClipPanel key={kind} kind={kind} trackId={song.trackId} title={title} artist={artist} clip={song.clip} coverUrl={coverUrl} />
        ) : (
        <>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-5 py-4">
          <canvas
            ref={canvasRef}
            aria-label={tr('card.lyricsPreview', { title })}
            role="img"
            className="h-auto max-h-[62vh] w-auto max-w-full rounded-xl shadow-lg shadow-black/50"
          />
        </div>

        <div className="flex gap-2 px-5 pt-1 pb-5">
          <button
            type="button"
            aria-label={tr('card.downloadLabel')}
            disabled={busy}
            onClick={() => void run('save')}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-white/10 px-4 py-3 text-sm font-semibold text-fg transition-colors hover:bg-white/14 disabled:pointer-events-none disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} {tr('card.download')}
          </button>
          {(
            <button
              type="button"
              aria-label={tr('card.shareLabel')}
              disabled={busy}
              onClick={() => void run('share')}
              className="inline-flex flex-1 items-center justify-center gap-2 rounded-full bg-accent px-4 py-3 text-sm font-semibold text-ink-950 transition-transform active:scale-95 disabled:pointer-events-none disabled:opacity-50"
            >
              <Share2 className="h-4 w-4" /> {tr('card.share')}
            </button>
          )}
        </div>
        <div className="px-5 pb-5">
          <InstagramStoryButton
            canvas={() => canvasRef.current}
            redrawWithoutImages={() => canvasRef.current && drawLyricCard(canvasRef.current, { title, artist, lines }, null)}
            filename="nocturne-lyrics.png"
            colors={() => storyColorsOf(schemeFor(coverRef.current, `${title}|${artist}`))}
            meta={{ title, text: artist ? `${title} — ${artist}` : title }}
            disabled={busy}
          />
        </div>
        </>
        )}
      </div>
    </div>,
    document.body
  )
}
