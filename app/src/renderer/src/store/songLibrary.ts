import { create } from 'zustand'
import type { Track } from '../api/types'
import { resources } from '../lib/resource'

/** The song whose place in the library is being looked at: the song menu opens the dialog, mounted once. */
export const useSongLibrary = create<{ track: Track | null; open(track: Track): void; close(): void }>((set) => ({
  track: null,
  open: (track) => set({ track }),
  close: () => set({ track: null })
}))

/** Cache key of "Added by me". */
export const ADDED = 'library:added'

/** Songs shared or not in this run, on top of what the loaded pages of "Added by me" say. */
export const useSharedSongs = create<Record<string, boolean>>(() => ({}))

// Once those pages are forgotten, the server is asked again and already knows.
resources.onInvalidate((prefix) => {
  if (ADDED.startsWith(prefix)) useSharedSongs.setState({}, true)
})
