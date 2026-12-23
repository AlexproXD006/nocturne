import { useSession } from '../services'

/** The server fills playlists from rules. */
export function useSmartPlaylistsEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.smartPlaylists === true)
}
