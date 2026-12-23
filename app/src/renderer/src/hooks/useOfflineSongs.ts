import { useMemo } from 'react'
import type { Track } from '../api/types'
import { useOffline } from '../services'

/** The stored songs that play with no connection. */
export function useOfflineSongs(): Track[] {
  const stored = useOffline((s) => s.tracks)
  const available = useOffline((s) => s.available)
  return useMemo(() => Object.values(stored).filter((x: Track) => x.id in available), [stored, available])
}
