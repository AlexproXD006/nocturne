import type { Track } from '../../api/types'
import { searchTracks } from '../searchRank'

/** Offline search over the tracks stored on this device. */
export function searchStored(tracks: readonly Track[], query: string, limit = 50): Track[] {
  return searchTracks(tracks, query, { limit })
}
