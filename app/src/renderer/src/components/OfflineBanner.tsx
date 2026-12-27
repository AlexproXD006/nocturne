import { LogIn, WifiOff } from 'lucide-react'
import type { ReactNode } from 'react'
import { useT } from '../i18n'
import { useConnectivity, useSession } from '../services'

/** Shown while the app cannot use the server: no connection, or the session ended. */
export function OfflineBanner(): ReactNode {
  const t = useT()
  const online = useConnectivity((s) => s.online)
  const ended = useSession((s) => s.ended)
  if (ended) {
    return (
      <div className="offline-banner relative z-20 shrink-0 px-3 pt-2 pb-1 md:px-2" role="status" data-testid="offline-banner">
        <div className="flex min-h-14 items-center gap-2 rounded-[18px] bg-ink-800 py-1.5 pr-2.5 pl-4 text-[13px]">
          <LogIn className="h-4 w-4 shrink-0 text-accent" aria-hidden />
          <p className="min-w-0 flex-1 font-medium">{t(`session.${ended}`)}</p>
          {ended !== 'disabled' && (
            <button
              type="button"
              onClick={() => useSession.getState().openLogin()}
              className="btn btn-quiet btn-small"
            >
              {t('login.submit')}
            </button>
          )}
        </div>
      </div>
    )
  }
  if (online) return null
  return (
    <div className="offline-banner relative z-20 shrink-0 px-3 pt-2 pb-1 md:px-2" role="status" data-testid="offline-banner">
      <div className="flex min-h-10 items-center gap-2 rounded-full bg-ink-800 py-1 pr-1 pl-4 text-[13px]">
        <WifiOff className="h-4 w-4 shrink-0 text-accent" aria-hidden />
        <p className="min-w-0 flex-1 truncate font-medium">{t('offline.banner')}</p>
        <button
          type="button"
          onClick={() => void useConnectivity.getState().probe()}
          className="btn btn-quiet btn-small"
        >
          {t('offline.retry')}
        </button>
      </div>
    </div>
  )
}
