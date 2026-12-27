import { useSyncExternalStore } from 'react'
import { onPulseMap, pulseMap } from '../player/pulse'

/** Outline of the song (0..255 per slice), or null while it is not known. */
export function useWave(trackId: string | undefined): Uint8Array | null {
  return useSyncExternalStore(onPulseMap, () => {
    const map = pulseMap()
    return map && map.trackId === trackId && map.wave.length > 0 ? map.wave : null
  })
}
