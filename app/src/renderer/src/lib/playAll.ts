import type { Track } from '../api/types'
import { loadAllPaged } from '../hooks/usePaged'
import type { QueueContext } from '../player/queue'
import { api, playback, usePlayer } from '../services'

/** Every song of an artist (capabilities.catalog). */
export function loadArtistTracks(id: string): Promise<Track[]> {
  return loadAllPaged(`library:artist:${id}`, (offset, limit, signal) => api.artistTracks(id, offset, limit, signal), 100)
}

/** Plays a list from its first song, or from any of them when shuffling. */
export function playList(tracks: Track[], context: QueueContext, shuffle: boolean): Promise<void> {
  return playback.playTracks(tracks, shuffle ? Math.floor(Math.random() * tracks.length) : 0, context, { shuffle })
}

/** Plays `tracks` at once and completes the queue when the whole list arrives. Only for this device. */
export function playStartingNow(tracks: Track[], context: QueueContext, loadAll: () => Promise<Track[]>, shuffle: boolean): Promise<void> {
  const playing = playList(tracks, context, shuffle)
  void loadAll().then(
    (all) => usePlayer.getState().extendContext(all, context),
    () => undefined // the failure has already been reported by the loader
  )
  return playing
}
