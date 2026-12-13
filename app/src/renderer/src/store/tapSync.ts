import { create } from 'zustand'
import type { Track } from '../api/types'
import { useSession } from '../services'
import type { SyncLine } from '../lyrics/tapSync'

/** Minimum a sync session needs to know about a track (a full Track is fetched when something else is missing). */
export type TapSyncTrack = Pick<Track, 'id' | 'title' | 'artists'> & Partial<Pick<Track, 'duration' | 'artwork' | 'album'>>

export interface TapSyncRequest {
  track: TapSyncTrack
  /** 'sync': tap along to plain text. 'tune': fine-adjust already timed lines. */
  mode: 'sync' | 'tune'
  /** Lines to sync (mode 'sync'). */
  texts?: string[]
  /** Timed lines (mode 'tune'). */
  lines?: SyncLine[]
  /** Shared timing offset the track currently has on the server; baked into the lines and reset on save. */
  offsetMs?: number
}

interface TapSyncState {
  req: TapSyncRequest | null
  open(req: TapSyncRequest): void
  close(): void
}

/** Full-screen tap-to-sync / fine-tune screen: the editor and the lyrics view open it, App renders it once. */
export const useTapSync = create<TapSyncState>((set) => ({
  req: null,
  open: (req) => set({ req }),
  close: () => set({ req: null })
}))

/** Capability gate shared by every entry point (sync saves through the user lyrics editor endpoint). */
export function useTapSyncEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.lyricsEditor === true)
}
