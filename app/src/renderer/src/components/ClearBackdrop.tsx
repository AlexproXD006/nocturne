import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { getEngine, usePlayer } from '../services'
import { readPosition, useFrame } from '../hooks/useClock'
import { pulseReader, readPulse } from '../player/pulse'
import { prefersReducedMotion } from '../store/settings'
import { useNowTrack } from '../hooks/useNowPlaying'
import { pickImage } from '../lib/url'
import { CG_LOOK, isClearTheme, resolveScheme, resolveSolid, scrimFor, WALLPAPER_LUM, wallpaperCss, type WallpaperId } from '../lib/clearGlass'
import { washFor } from '../lib/glass27/look'
import { cachedPalette, extractPalette } from '../lib/color'
import { useClearEnv } from '../hooks/useClearGlass'
import { useSettings } from '../store/settings'
import { useUi } from '../store/ui'
import { cx } from './common'
import { Glass27Stage } from './Glass27Stage'

/** Keeps the previous layer underneath while the new one fades in (max two layers). */
function useLayers(key: string | undefined): string[] {
  const [layers, setLayers] = useState<string[]>(key ? [key] : [])
  useEffect(() => {
    if (!key) return
    setLayers((prev) => (prev[prev.length - 1] === key ? prev : [...prev.slice(-1), key]))
  }, [key])
  return layers
}

/**
 * Clear Glass wallpaper: ONE blurred layer behind the islands (no per-row blur anywhere).
 *  - "cover": the current track's artwork, rendered from a tiny thumbnail and scaled up, so the blur is
 *    cheap and the layer is composited once; a track change crossfades two layers.
 *  - otherwise a built-in generated wallpaper (CSS gradients / inline SVG, no image files).
 * A scheme-coloured scrim (CSS, `.cg-scrim`) sits on top to keep text readable over any wallpaper.
 * Renders nothing when the OS draws the backdrop (Electron acrylic / mica / vibrancy) or in solid mode.
 */
export const ClearBackdrop = memo(function ClearBackdrop(): ReactNode {
  const active = useSettings((s) => isClearTheme(s.theme))
  const real = useSettings((s) => s.theme === 'glass27')
  const solid = useSettings((s) => s.clear.reduceTransparency)
  const env = useClearEnv()
  const [failed, setFailed] = useState(false)
  const wallpaper = useSettings((s) => s.clear.wallpaper)
  if (!active) return null
  if (real && !failed && !resolveSolid({ reduceTransparency: solid }, env)) return <Glass27 wallpaper={wallpaper} onFail={() => setFailed(true)} />
  return <Layer wallpaper={wallpaper} />
})

/** Glass27: the panes are drawn too, with the wallpaper bent and frosted by each. */
function Glass27({ wallpaper, onFail }: { wallpaper: WallpaperId; onFail: () => void }): ReactNode {
  const artwork = useNowTrack()?.artwork
  const src = wallpaper === 'cover' ? pickImage(artwork, 640) : undefined
  const small = wallpaper === 'cover' ? pickImage(artwork, 160) : undefined
  const clear = useSettings((s) => s.clear)
  const reduced = prefersReducedMotion(useSettings((s) => s.motion))
  const { systemDark } = useClearEnv()
  const scheme = resolveScheme(clear.scheme, systemDark)
  const lum = Math.min(1, useWallLum(small, wallpaper === 'cover' ? 'lilac' : wallpaper) + (clear.beatGlow ? 0.06 : 0))
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      <Glass27Stage cover={src} wallpaper={wallpaper} scheme={scheme} wash={washFor(lum, scheme, clear.transparency / 100)} reduced={reduced} onFail={onFail} />
      <BeatGlow />
    </div>
  )
}

function Layer({ wallpaper }: { wallpaper: WallpaperId }): ReactNode {
  const artwork = useNowTrack()?.artwork
  const src = pickImage(artwork, 160)
  const useCover = wallpaper === 'cover' && Boolean(src)
  const layers = useLayers(useCover ? src : undefined)
  // Without a cover (or a non-cover choice) the built-in wallpaper shows; "cover" falls back to the lilac haze (grey ribbons read as "off").
  const css = wallpaperCss(wallpaper === 'cover' ? 'lilac' : wallpaper)
  const veil = useVeil(useCover ? src : undefined, wallpaper === 'cover' ? 'lilac' : wallpaper)
  return (
    <div aria-hidden data-testid="clear-backdrop" data-wallpaper={useCover ? 'cover' : wallpaper} className="cg-wp pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      {!useCover && <div className="cg-wp-fill absolute inset-0" style={{ background: css ?? undefined }} />}
      {useCover &&
        layers.map((url, i) => (
          <img
            key={url}
            src={url}
            alt=""
            draggable={false}
            decoding="async"
            className={cx('cg-wp-cover', i === layers.length - 1 && layers.length > 1 && 'ambient-in')}
          />
        ))}
      <BeatGlow />
      <div className="cg-scrim absolute inset-0" style={veil} />
    </div>
  )
}

/** Wallpaper luminance: the cover's palette (75th percentile), or the built-in wallpaper's known value. */
function useWallLum(src: string | undefined, builtin: Exclude<WallpaperId, 'cover'>): number {
  const [lum, setLum] = useState<number | null>(() => (src ? (cachedPalette(src)?.luminance ?? null) : null))
  useEffect(() => {
    if (!src) return setLum(null)
    const hit = cachedPalette(src)
    if (hit !== undefined) return setLum(hit?.luminance ?? null)
    let alive = true
    extractPalette(src)
      .then((p) => alive && setLum(p?.luminance ?? null))
      .catch(() => alive && setLum(null))
    return () => {
      alive = false
    }
  }, [src])
  // Unknown cover (loading / failed): assume a fairly bright one, so text is never at risk.
  return src ? (lum ?? 0.45) : (WALLPAPER_LUM[builtin] ?? 0.45)
}

/** The veil over the wallpaper: the scheme's light tint, denser only when this wallpaper needs it for legible text. */
function useVeil(src: string | undefined, builtin: Exclude<WallpaperId, 'cover'>): CSSProperties {
  const schemePref = useSettings((s) => s.clear.scheme)
  const transparency = useSettings((s) => s.clear.transparency)
  const { systemDark } = useClearEnv()
  const scheme = resolveScheme(schemePref, systemDark)
  const beat = useSettings((s) => s.clear.beatGlow)
  // The beat glow adds up to ~35 % of the accent's light behind the text: count it in the veil.
  const lum = Math.min(1, useWallLum(src, builtin) + (beat ? 0.06 : 0))
  const a = scrimFor(lum, scheme, transparency / 100)
  const { r, g, b } = CG_LOOK[scheme].tint
  return { background: `rgba(${r}, ${g}, ${b}, ${a})`, transition: 'background-color 600ms ease' }
}

/**
 * A glow in the accent colour (which follows the cover by default) behind the veil, pulsing with the bass.
 * Same analyser reading as the Adaptive theme's pulse; writes opacity / transform straight to the DOM.
 * Off with reduced motion or when the setting is disabled; idles at a faint level while paused,
 * and holds still under the fullscreen player, which covers it.
 */
function BeatGlow(): ReactNode {
  const enabled = useSettings((s) => s.clear.beatGlow)
  const motion = useSettings((s) => s.motion)
  const playing = usePlayer((p) => p.status === 'playing')
  const reduced = prefersReducedMotion(motion)
  const ref = useRef<HTMLDivElement | null>(null)
  const st = useRef({ level: 0, written: -1, r: pulseReader() })
  const covered = useUi((u) => u.fullscreen)
  const on = enabled && !reduced && playing
  useEffect(() => {
    if (on || !ref.current) return
    st.current.level = 0
    st.current.written = -1
    ref.current.style.opacity = '0.35'
    ref.current.style.transform = 'scale(1)'
  }, [on])
  useFrame((dt) => {
    const s = st.current
    const { bass } = readPulse(s.r, dt, { engine: getEngine(), position: readPosition(), playing: true })
    const rate = bass > s.level ? 30 : 5
    s.level += (bass - s.level) * (1 - Math.exp(-rate * dt))
    const p = Math.min(1, Math.max(0, (s.level - 0.12) / 0.55))
    if (Math.abs(p - s.written) < 0.004 || !ref.current) return
    s.written = p
    ref.current.style.opacity = (0.35 + 0.65 * p).toFixed(3)
    ref.current.style.transform = `scale(${(1 + 0.06 * p).toFixed(4)})`
  }, on && !covered)
  if (!enabled || reduced) return null
  return <div ref={ref} data-testid="cg-beat-glow" className="cg-beat absolute inset-0" style={{ opacity: 0.35 }} />
}
