import type { Track } from '../api/types'

/** True for items streamed from YouTube (id `yt:<videoId>`): not in the library, nothing stored for them. */
export function isStreamed(track: Pick<Track, 'id' | 'source'> | null | undefined): boolean {
  return Boolean(track && (track.source === 'youtube' || track.id.startsWith('yt:')))
}

export const youtubeVideoId = (track: Pick<Track, 'id'>): string => track.id.replace(/^yt:/, '')
