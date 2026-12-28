import { useEffect, useId, type ReactNode } from 'react'
import { useChatEnabled } from '../hooks/useFriends'
import { useT, type MessageKey } from '../i18n'
import type { PushReason } from '../platform/push'
import { Row, Toggle } from '../pages/SettingsControls'
import { platform, usePush, useSession } from '../services'

const WHY: Record<PushReason, MessageKey> = {
  homeScreen: 'push.homeScreen',
  iosApp: 'push.iosApp',
  desktopApp: 'push.desktopApp',
  here: 'push.here'
}

/** True when friends can write and the server can tell a closed app (capabilities.push). */
export function usePushEnabled(): boolean {
  const chat = useChatEnabled()
  const push = useSession((s) => s.server?.capabilities?.push === true)
  return chat && push
}

export function PushSettings(): ReactNode {
  const tr = useT()
  const id = useId()
  const { status, reason, busy, error, turnOn, turnOff, refresh } = usePush()

  // The permission is changed outside the app.
  useEffect(() => {
    const look = (): void => {
      if (document.visibilityState === 'visible') void refresh()
    }
    look()
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [refresh])

  if (status === 'unsupported') return <Row label={tr('push.messages')} hint={tr(WHY[reason])} />
  const hint = (
    <>
      <p>{tr('push.help')}</p>
      {status === 'denied' && <p className="mt-1 text-fg">{tr(platform.kind === 'android' ? 'push.deniedAndroid' : 'push.deniedWeb')}</p>}
      {error && (
        <p role="alert" className="mt-1 text-fg">
          {error}
        </p>
      )}
    </>
  )
  return (
    <Row label={tr('push.messages')} hint={hint} htmlFor={status ? id : undefined}>
      {status ? (
        <Toggle id={id} label={tr('push.messages')} checked={status === 'on'} disabled={busy || status === 'denied'} onChange={(on) => void (on ? turnOn() : turnOff())} />
      ) : (
        // Keeps the room of the switch until it is known how it is.
        <span aria-hidden className="set-switch-room block h-7 w-12" />
      )}
    </Row>
  )
}
