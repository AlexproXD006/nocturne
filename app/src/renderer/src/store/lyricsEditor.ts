import { create } from 'zustand'
import type { Track } from '../api/types'
import { useSession } from '../services'
import { isStreamed } from '../lib/streamed'

interface LyricsEditorState {
  track: Track | null
  open(track: Track): void
  close(): void
}

/** Global lyrics editor: the track menu and the lyrics view open it, App renders it once. */
export const useLyricsEditor = create<LyricsEditorState>((set) => ({
  track: null,
  open: (track) => (isStreamed(track) ? undefined : set({ track })),
  close: () => set({ track: null })
}))

/** True when the connected server implements the user lyrics editor (older servers: hidden). */
export function useLyricsEditorEnabled(): boolean {
  return useSession((s) => s.server?.capabilities?.lyricsEditor === true)
}
