import { useEffect } from 'react'
import { api, useConnectivity, useSession } from '../services'
import { resources } from '../lib/resource'
import type { FriendsOverview } from '../api/types'
import { useResource, type ResourceState } from './useResource'

/** Everything about friends is cached under this prefix, so one call refreshes all that is on screen. */
export const FRIENDS = 'friends:'
export const refreshFriends = (): void => resources.invalidate(FRIENDS)

/** True when the server has friends and profiles (capabilities.social). */
export function useSocial(): boolean {
  return useSession((s) => s.server?.capabilities?.social === true)
}

/** True when friends can write to each other (capabilities.chat). */
export function useChatEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.social === true && s.server.capabilities.chat === true)
}

/** How often what friends are listening to is asked for: nobody is told when a friend changes song. */
const LIVE_MS = 30_000

/** Friends, requests and what they are listening to. `live`: kept up to date while the screen is visible. */
export function useFriends(live = false): ResourceState<FriendsOverview> {
  const on = useSocial()
  const res = useResource<FriendsOverview>(on ? `${FRIENDS}overview` : null, (signal) => api.friends(signal))
  const online = useConnectivity((s) => s.online)
  const { reload } = res
  useEffect(() => {
    if (!live || !on || !online) return
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') reload()
    }, LIVE_MS)
    return () => clearInterval(id)
  }, [live, on, online, reload])
  return res
}

/** What is waiting for an answer or to be read: the number on the tab. */
export function waitingCount(f: FriendsOverview | undefined): number {
  return f ? f.received.length + (f.unreadMessages ?? f.unreadSongs) : 0
}
