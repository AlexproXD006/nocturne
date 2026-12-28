import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Copy, Download, Link2, Loader2, Share2, X } from 'lucide-react'
import { useLiveGlass } from '../hooks/useLiveGlass'
import { api, platform, useSession } from '../services'
import { useUi } from '../store/ui'
import { useSongShare } from '../store/songShare'
import { prefersReducedMotion, useSettings } from '../store/settings'
import { useOverlay } from '../hooks/useOverlay'
import { pickImage } from '../lib/url'
import { cx } from './common'
import { ensureCardFonts, loadCardImage, schemeFor } from '../lib/lyricCard'
import { exportCard } from '../lib/cardExport'
import { drawSongCard, type SongCardVariant } from '../lib/songCard'
import { storyColorsOf } from '../lib/cardColors'
import { canFetchShareLink, canNativeShareText, copyText, nativeShareText, shareUrlOf, songShareText } from '../lib/shareText'
import { InstagramStoryButton } from './InstagramStoryButton'
import { SongLibraryHost } from './SongLibrary'
import type { ImageIntent } from '../platform'
import type { ShareLink, Track } from '../api/types'
import { useT, type MessageKey } from '../i18n'

const VARIANTS: Array<{ id: SongCardVariant; label: MessageKey }> = [
  { id: 'story', label: 'card.story' },
  { id: 'square', label: 'card.square' }
]

type LinkState = { status: 'idle' | 'loading' } | { status: 'done'; url: string | null; link: ShareLink | null }

/** Fetches the public link of a track once per open. Never throws: failures just mean "no link". */
export function useShareLink(trackId: string): LinkState {
  const enabled = useSession((s) => canFetchShareLink(s.server?.capabilities))
  const [state, setState] = useState<LinkState>(enabled ? { status: 'loading' } : { status: 'done', url: null, link: null })
  useEffect(() => {
    if (!enabled) {
      setState({ status: 'done', url: null, link: null })
      return
    }
    const ctl = new AbortController()
    setState({ status: 'loading' })
    api
      .trackShareLink(trackId, ctl.signal)
      .then((link) => !ctl.signal.aborted && setState({ status: 'done', url: shareUrlOf(link), link }))
      .catch(() => !ctl.signal.aborted && setState({ status: 'done', url: null, link: null }))
    return () => ctl.abort()
  }, [trackId, enabled])
  return state
}

/** What the song menu opens about one song: the share sheet and its place in the library (mounted once in App). */
export function SongShareHost(): ReactNode {
  const track = useSongShare((s) => s.track)
  const close = useSongShare((s) => s.close)
  return (
    <>
      {track && <SongShare key={track.id} track={track} onClose={close} />}
      <SongLibraryHost />
    </>
  )
}

export function SongShare({ track, onClose }: { track: Track; onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stickerRef = useRef<HTMLCanvasElement | null>(null)
  const coverRef = useRef<HTMLImageElement | null>(null)
  const [variant, setVariant] = useState<SongCardVariant>('story')
  const [coverVersion, setCoverVersion] = useState(0)
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState(false)
  const sheetRef = useRef<HTMLDivElement>(null)

  const title = track.title
  const artist = track.artists.map((a) => a.name).join(', ')
  const album = track.album?.title
  const coverUrl = pickImage(track.artwork, 800)
  const link = useShareLink(track.id)
  const url = link.status === 'done' ? link.url : null
  const text = songShareText(title, artist, url)
  const content = useMemo(() => ({ title, artist, album }), [title, artist, album])
  const nativeText = canNativeShareText(platform.kind)

  const requestClose = useCallback((): void => {
    if (reduced) return onClose()
    setClosing((c) => {
      if (!c) window.setTimeout(onClose, 160)
      return true
    })
  }, [reduced, onClose])
  useOverlay(requestClose)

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

  useEffect(() => {
    let alive = true
    void ensureCardFonts().then(() => {
      const canvas = canvasRef.current
      if (!alive || !canvas) return
      drawSongCard(canvas, variant, content, coverRef.current)
    })
    return () => {
      alive = false
    }
  }, [variant, content, coverVersion])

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

  const filename = 'nocturne-song.png'
  const meta = { title, text }

  const runImage = async (intent: ImageIntent): Promise<void> => {
    const canvas = canvasRef.current
    if (!canvas) return
    setBusy(true)
    try {
      const result = await exportCard(canvas, () => drawSongCard(canvas, variant, content, null), filename, intent, meta)
      if (result === 'saved') toast(tr('card.saved'))
      else if (result === 'copied') toast(tr('card.copied'))
    } catch {
      toast(intent === 'share' ? tr('card.shareFailed') : tr('card.imageFailed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  const doCopy = async (): Promise<void> => {
    try {
      await copyText(text)
      toast(url ? tr('share.linkCopied') : tr('share.textCopied'))
    } catch {
      toast(tr('share.copyFailed'), 'error')
    }
  }

  const doShareText = async (): Promise<void> => {
    try {
      await nativeShareText(platform.kind, text, title)
    } catch {
      toast(tr('card.shareFailed'), 'error')
    }
  }

  // The Instagram sticker is always the square card, whatever the preview shows.
  const stickerCanvas = (): HTMLCanvasElement => {
    const c = stickerRef.current ?? document.createElement('canvas')
    stickerRef.current = c
    drawSongCard(c, 'square', content, coverRef.current)
    return c
  }

  const linking = link.status === 'loading'

  useLiveGlass(sheetRef)

  return createPortal(
    <div
      className={cx(
        'g-scrim fixed inset-0 z-[130] flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4',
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
        aria-label={tr('share.title')}
        className={cx(
          'g-pop g-sheet flex max-h-[94dvh] w-full flex-col overflow-hidden border border-line bg-ink-850 pb-[env(safe-area-inset-bottom)] sm:max-w-md sm:pb-0',
          !reduced && (closing ? 'modal-pop-out' : 'modal-pop')
        )}
      >
        <div className="flex items-center justify-between gap-4 px-5 pt-5 pb-1">
          <h2 className="text-lg font-bold tracking-tight">{tr('share.title')}</h2>
          <button
            type="button"
            aria-label={tr('share.close')}
            onClick={requestClose}
            className="-mt-1 -mr-2 inline-flex h-11 w-11 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-white/8 hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 pt-3" role="group" aria-label={tr('card.shapeGroup')}>
          <div className="inline-flex rounded-full bg-white/[0.07] p-1 [&>[aria-pressed=false]]:!bg-transparent">
            {VARIANTS.map((v) => (
              <button
                key={v.id}
                type="button"
                aria-pressed={variant === v.id}
                onClick={() => setVariant(v.id)}
                className="chip"
              >
                {tr(v.label)}
              </button>
            ))}
          </div>
        </div>

        {/* One scroll for all of it: with one for the picture and another for the buttons, neither showed what was left. */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="flex justify-center px-5 py-4">
            <canvas
              ref={canvasRef}
              role="img"
              aria-label={tr('share.preview', { title })}
              className="h-auto max-h-[clamp(180px,94dvh-420px,44vh)] w-auto max-w-full rounded-[14px] shadow-lg shadow-black/50"
            />
          </div>

          <p role="status" className="px-5 pb-2 text-center text-xs text-fg-muted">
            {linking ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin" /> {tr('share.linkLooking')}
              </span>
            ) : url ? (
              tr('share.linkFound')
            ) : (
              tr('share.linkNone')
            )}
          </p>

          <div className="flex flex-col gap-2 px-5 pb-5">
            <InstagramStoryButton
              canvas={stickerCanvas}
              redrawWithoutImages={() => stickerRef.current && drawSongCard(stickerRef.current, 'square', content, null)}
              filename={filename}
              colors={() => storyColorsOf(schemeFor(coverRef.current, `${title}|${artist}`))}
              meta={meta}
              disabled={busy}
            />
            <div className="flex flex-col gap-2 min-[400px]:flex-row">
              <button type="button" disabled={busy} onClick={() => void runImage('share')} className="btn btn-main min-[400px]:!flex-1">
                <Share2 className="h-4 w-4" /> {tr('share.image')}
              </button>
              <button type="button" disabled={busy} onClick={() => void runImage('save')} className="btn btn-quiet min-[400px]:!flex-1">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />} {tr('share.save')}
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={linking} onClick={() => void doCopy()} className="btn btn-quiet !flex-1">
                <Copy className="h-4 w-4" /> {url ? tr('share.copyLink') : tr('share.copyText')}
              </button>
              {nativeText && (
                <button type="button" disabled={linking} onClick={() => void doShareText()} className="btn btn-quiet !flex-1">
                  <Link2 className="h-4 w-4" /> {url ? tr('share.shareLink') : tr('share.shareText')}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
