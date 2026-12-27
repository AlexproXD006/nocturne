import { create } from 'zustand'
import type { Track } from '../api/types'

/** The song about to be sent to a friend: opens the dialog mounted at the root of the app. `to`: who goes first. */
export const useSendSong = create<{ track: Track | null; to: string | null; open(track: Track, to?: string): void; close(): void }>((set) => ({
  track: null,
  to: null,
  open: (track, to) => set({ track, to: to ?? null }),
  close: () => set({ track: null, to: null })
}))
