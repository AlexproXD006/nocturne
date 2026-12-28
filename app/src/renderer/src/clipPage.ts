import '@fontsource-variable/inter'
import type { TrackPulse } from './api/types'
import { loadMoonLoop } from './lib/brandMark'
import { encodeVideo } from './lib/encodeVideo'
import { ensureCardFonts, loadCardImage } from './lib/lyricCard'
import { CLIP_FPS, type ClipLine } from './lib/lyricClip'
import { VIDEO_SIZE, lyricVideo } from './lib/lyricVideo'
import { beatEnvelope, decodePulse } from './player/pulse'

/**
 * The page that the server opens in a browser of its own to make a lyric video with its graphics card
 * (server/nocturne_api/clip_render.py). The address says where the work is: #<key>. Without one it does nothing.
 */
interface Job {
  title: string
  artist: string
  start: number
  seconds: number
  lines: ClipLine[]
  pulse: TrackPulse | null
}

/** The encoder works on the processor and does not fill it alone. More than two gain nothing. */
const ENCODERS = 2

/** Without a card each frame takes longer than on a phone: better to say so than to try. */
export function hasGraphicsCard(): boolean {
  const gl = document.createElement('canvas').getContext('webgl')
  const info = gl?.getExtension('WEBGL_debug_renderer_info')
  return !!gl && !!info && !/swiftshader|llvmpipe|software/i.test(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)))
}

/**
 * The text is measured before it is painted, so its letters have to be here first. What this font does not have (emoji,
 * Japanese) would come out as boxes, because this machine has no others: the phone has them, and draws those videos.
 */
export async function loadLetters(text: string): Promise<void> {
  const letters = [...new Set(text.replace(/\s/g, ''))]
  const faces = await Promise.all(letters.map((c) => document.fonts.load(`800 96px 'Inter Variable'`, c)))
  const missing = letters.filter((_, i) => faces[i]!.length === 0)
  if (missing.length) throw new Error(`letters missing: ${missing.slice(0, 5).join(' ')}`)
}

export async function work(key: string): Promise<void> {
  const at = (what: string): string => `/${key}/${what}`
  try {
    if (!hasGraphicsCard()) throw new Error('no graphics card')
    const res = await fetch(at('job'))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { title, artist, start, seconds, lines, pulse } = (await res.json()) as Job
    await loadLetters(['Nocturne…', title, artist, ...lines.flatMap((l) => [l.text, l.background ?? ''])].join(''))
    const [cover, moon] = await Promise.all([loadCardImage(at('cover')), loadMoonLoop(), ensureCardFonts()])
    const map = pulse && decodePulse('', pulse)
    const draw = lyricVideo({
      title,
      artist,
      clip: { start, seconds, lines },
      cover,
      moon,
      beat: map ? (t) => beatEnvelope(map, start + t) : undefined
    })
    const { blob, codec, fps } = await encodeVideo({ width: VIDEO_SIZE.w, height: VIDEO_SIZE.h, fps: CLIP_FPS, seconds, parts: ENCODERS, draw })
    await fetch(at(`done?codec=${codec}&fps=${fps}`), { method: 'POST', body: blob })
  } catch (err) {
    await fetch(at('failed'), { method: 'POST', body: String(err).slice(0, 200) }).catch(() => undefined)
  }
}

const key = location.hash.slice(1)
if (/^[0-9a-f]{32}$/.test(key)) void work(key)
