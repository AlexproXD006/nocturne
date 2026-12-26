import { useEffect, useState, type ReactNode } from 'react'
import { Download, Loader2, X } from 'lucide-react'
import { useT } from '../i18n'
import { platform, useSession } from '../services'
import { useUpdates } from '../store/updates'
import { useUpdateReveal } from '../store/updateNotifications'
import { readJson, writeJson } from '../lib/storage'

const DISMISS_KEY = 'nocturne.update.dismissed'

/** The version the user last tapped "Later" on, so we don't nag for the same build. */
function readDismissed(): string {
  return readJson<string>(DISMISS_KEY, '', (v): v is string => typeof v === 'string')
}

/**
 * Top-of-app banner shown only on native builds (Android / desktop) when the update feed
 * advertises a newer version. Android and the Windows installer build download the update inside the app
 * (progress in the pill) and then hand it to the installer; elsewhere the button opens the download link.
 * Never shown on web (the browser app self-updates).
 */
export function UpdateBanner(): ReactNode {
  const t = useT()
  const status = useSession((s) => s.status)
  const available = useUpdates((s) => s.available)
  const latest = useUpdates((s) => s.latest)
  const downloadUrl = useUpdates((s) => s.downloadUrl)
  const autoCheck = useUpdates((s) => s.autoCheck)
  const phase = useUpdates((s) => s.phase)
  const progress = useUpdates((s) => s.progress)
  const start = useUpdates((s) => s.start)
  const [dismissed, setDismissed] = useState<string>(() => readDismissed())
  // Set when the user tapped the "update available" system notification: show even if dismissed.
  const revealed = useUpdateReveal((s) => s.version)

  // After sign-in and from time to time, on native builds only. autoCheck knows when it is due: a short interval
  // also catches a computer that wakes up.
  useEffect(() => {
    if (status !== 'signedIn' || platform.hostedOrigin || platform.kind === 'web') return
    autoCheck()
    const timer = setInterval(autoCheck, 15 * 60_000)
    return () => clearInterval(timer)
  }, [status, autoCheck])

  if (platform.hostedOrigin || platform.kind === 'web') return null
  if (!available || !latest || !downloadUrl) return null
  const busy = phase === 'downloading' || phase === 'installing' || phase === 'ready' || phase === 'permission'
  if (dismissed === latest.version && revealed !== latest.version && !busy) return null
  const pct = progress == null ? null : Math.round(progress * 100)
  const message =
    phase === 'downloading'
      ? pct == null ? t('update.downloading') : t('update.downloadingPct', { pct })
      : phase === 'ready'
        ? t('update.ready', { version: latest.version })
        : phase === 'permission'
          ? t('update.permission')
          : phase === 'installing'
            ? t('update.installing')
            : phase === 'error'
              ? t('update.failed')
              : t('update.banner', { version: latest.version })
  const action =
    phase === 'error' ? t('update.retry') : phase === 'ready' || phase === 'permission' ? (platform.kind === 'desktop' ? t('update.installRestart') : t('update.install')) : t('update.install')

  const dismiss = (): void => {
    try {
      writeJson(DISMISS_KEY, latest.version)
    } catch {
      /* ignore */
    }
    setDismissed(latest.version)
    useUpdateReveal.getState().reveal(null)
  }

  return (
    <div className="update-banner relative z-20 shrink-0 px-3 pb-2 pt-2" role="status" data-testid="update-banner">
      <BannerFlag />
      <div className="update-pill relative flex min-h-12 items-center gap-2 overflow-hidden rounded-full border border-line bg-ink-900/90 py-1.5 pl-4 pr-1.5 text-sm shadow-lg">
        {phase === 'downloading' && (
          <div
            className="absolute inset-x-0 bottom-0 h-[3px] bg-accent/25"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct ?? undefined}
            data-testid="update-progress"
          >
            <div className={`h-full bg-accent transition-[width] duration-300 ${pct == null ? 'w-1/3 animate-pulse' : ''}`} style={pct == null ? undefined : { width: `${pct}%` }} />
          </div>
        )}
        <p className="min-w-0 flex-1 text-[13px] leading-tight" aria-live="polite">
          <span className="font-semibold">{message}</span>
        </p>
        {phase === 'downloading' || phase === 'installing' ? (
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center text-accent" aria-hidden>
            <Loader2 className="h-4 w-4 animate-spin" />
          </span>
        ) : (
          <button
            type="button"
            onClick={() => void start()}
            data-testid="update-action"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-accent px-3.5 py-2 font-semibold text-ink-950 hover:opacity-90"
          >
            <Download className="h-4 w-4" /> {action}
          </button>
        )}
        {!busy && <button
          type="button"
          onClick={dismiss}
          aria-label={t('update.dismiss')}
          title={t('update.later')}
          className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fg-muted hover:text-fg"
        >
          <X className="h-4 w-4" />
        </button>}
      </div>
    </div>
  )
}

/** Marks <html> while the banner is mounted so the shell header stops re-applying the status-bar inset. */
function BannerFlag(): null {
  useEffect(() => {
    const el = document.documentElement
    el.setAttribute('data-update-banner', '')
    return () => el.removeAttribute('data-update-banner')
  }, [])
  return null
}
