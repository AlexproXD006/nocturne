import { useEffect, useRef, type RefObject } from 'react'
import { api, getEngine, useSession } from '../services'
import { decodePulse, pulseReader, readPulse, setPulseMap, type PulseMap } from '../player/pulse'
import { readPosition, useFrame } from './useClock'
import { useNowTrack } from './useNowPlaying'

const KEEP = 12
const maps = new Map<string, PulseMap | null>()

/** Mounted once: keeps the pulse map of the current song loaded. Failures are silent (decoration only). */
export function usePulseLoader(): void {
  const id = useNowTrack()?.id
  const supported = useSession((s) => s.server?.capabilities?.trackPulse === true)
  useEffect(() => {
    const known = id ? maps.get(id) : null
    setPulseMap(known ?? null)
    if (!id || !supported || known !== undefined) return
    const ctl = new AbortController()
    // A short wait: skipping through songs should not make the server analyse each one.
    const timer = setTimeout(() => {
      api
        .trackPulse(id, ctl.signal)
        .then((p) => {
          const m = decodePulse(id, p)
          maps.set(id, m)
          if (maps.size > KEEP) maps.delete(maps.keys().next().value!)
          if (!ctl.signal.aborted) setPulseMap(m)
        })
        .catch(() => undefined)
    }, 600)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [id, supported])
}

/** Writes the beat (0..1) straight to an element's `--beat`, so only that element restyles. */
export function useBeatVar(ref: RefObject<HTMLElement | null>, playing: boolean, enabled: boolean): void {
  const st = useRef({ r: pulseReader(), level: 0, written: 0 })
  const active = playing && enabled
  useFrame((dt) => {
    const s = st.current
    const p = readPulse(s.r, dt, { engine: getEngine(), position: readPosition(), playing: true })
    const target = p.beat ?? Math.min(1, Math.max(0, (p.bass - 0.3) / 0.45))
    s.level = Math.min(1, Math.max(0, s.level + (target - s.level) * (1 - Math.exp(-(target > s.level ? 40 : 10) * dt))))
    if (Math.abs(s.level - s.written) < 0.004 || !ref.current) return
    s.written = s.level
    ref.current.style.setProperty('--beat', s.level.toFixed(3))
  }, active)
  useEffect(() => {
    if (active) return
    st.current.level = st.current.written = 0
    ref.current?.style.setProperty('--beat', '0')
  }, [active, ref])
}
