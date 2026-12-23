import { useEffect, useRef } from 'react'
import { pushOverlay } from '../lib/overlays'

/** Makes the Android back button close this overlay (through `onClose`) before it changes page. */
export function useOverlay(onClose: () => void, active = true): void {
  const ref = useRef(onClose)
  ref.current = onClose

  useEffect(() => {
    if (!active) return
    return pushOverlay(() => ref.current())
  }, [active])
}
