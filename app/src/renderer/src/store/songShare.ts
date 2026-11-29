import { create } from 'zustand'
import type { Track } from '../api/types'

interface SongShareState {
  track: Track | null
  open(track: Track): void
  close(): void
}

/** Global "Share song" sheet: the track menu and the fullscreen player open it, App renders it once. */
export const useSongShare = create<SongShareState>((set) => ({
  track: null,
  open: (track) => set({ track }),
  close: () => set({ track: null })
}))
