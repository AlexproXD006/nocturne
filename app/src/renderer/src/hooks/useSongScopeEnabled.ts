import { useSession } from '../services'

/** Each account has its own library and chooses what it shares with everybody. */
export function useSongScopeEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.songScope === true)
}
