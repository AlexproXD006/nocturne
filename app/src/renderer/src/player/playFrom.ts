import type { Track } from '../api/types'
import { playback, usePlayer } from '../services'
import type { QueueContext } from './queue'

/** Resolves when the local player reports "playing" (or after `maxMs`). Seeks sent earlier are dropped by the engines. */
export async function waitUntilPlaying(maxMs = 5000): Promise<boolean> {
  for (let waited = 0; waited < maxMs; waited += 100) {
    if (usePlayer.getState().status === 'playing') return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return usePlayer.getState().status === 'playing'
}

/** Plays `track` and, when `seconds` > 0, jumps there as soon as the audio runs. */
export async function playTrackFrom(track: Track, seconds: number | null | undefined, context: QueueContext | null = null): Promise<void> {
  await playback.playTracks([track], 0, context)
  if (typeof seconds === 'number' && seconds > 0) {
    await waitUntilPlaying()
    playback.seek(seconds)
  }
}
