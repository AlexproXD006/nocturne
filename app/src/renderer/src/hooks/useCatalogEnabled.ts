import { useSession } from '../services'

/** The server has genres, album sorting and every song of an artist. */
export function useCatalogEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.catalog === true)
}
