import { useEffect } from 'react'
import { api, useSession } from '../services'
import { resources } from '../lib/resource'
import { isAdmin } from '../store/session'
import { useResource } from './useResource'

const COUNT = 'admin:mailbox-count'
export const MAILBOX = 'admin:diagnostics'
const EVERY_MS = 5 * 60_000

/** True when people can write to the administrators (capabilities.feedback). */
export function useFeedbackEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.feedback === true)
}

/** How much there is in the mailbox to look at. Nothing is asked for who is not an administrator. */
export function useMailboxCount(): number {
  const enabled = useFeedbackEnabled()
  const on = useSession(isAdmin) && enabled
  const count = useResource<number>(on ? COUNT : null, async (signal) => (await api.adminMailboxCount(signal)).open)
  const { reload } = count
  useEffect(() => {
    if (!on) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, EVERY_MS)
    return () => clearInterval(id)
  }, [on, reload])
  return on ? (count.data ?? 0) : 0
}

export function mailboxChanged(): void {
  resources.invalidate(MAILBOX)
  resources.invalidate(COUNT)
}
