import type { StemFile, StemFormat, StemName, StemsInfo } from '../api/types'

/** The four stems the mixer plays (instrumental is the "mix minus vocals" file, used for karaoke / download). */
export const MIXER_STEMS = ['vocals', 'drums', 'bass', 'other'] as const
export type MixerStem = (typeof MIXER_STEMS)[number]

export const STEM_FORMATS: StemFormat[] = ['flac', 'wav', 'mp3']

export interface StemChannel {
  /** 0..1 fader. */
  gain: number
  mute: boolean
  solo: boolean
}

export type MixerState = Record<MixerStem, StemChannel>

export const DEFAULT_MIXER: MixerState = {
  vocals: { gain: 1, mute: false, solo: false },
  drums: { gain: 1, mute: false, solo: false },
  bass: { gain: 1, mute: false, solo: false },
  other: { gain: 1, mute: false, solo: false }
}

export function cloneMixer(m: MixerState = DEFAULT_MIXER): MixerState {
  return {
    vocals: { ...m.vocals },
    drums: { ...m.drums },
    bass: { ...m.bass },
    other: { ...m.other }
  }
}

/**
 * The gain each stem actually plays at: faders scaled by mute / solo. With any solo active, only
 * soloed stems are audible (a muted+soloed stem stays muted).
 */
export function effectiveGains(m: MixerState): Record<MixerStem, number> {
  const anySolo = MIXER_STEMS.some((n) => m[n].solo)
  const out = {} as Record<MixerStem, number>
  for (const n of MIXER_STEMS) {
    const c = m[n]
    const audible = !c.mute && (!anySolo || c.solo)
    out[n] = audible ? clamp01(c.gain) : 0
  }
  return out
}

export function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0
}

export function isActiveStatus(s: StemsInfo['status'] | undefined): boolean {
  return s === 'queued' || s === 'running'
}

export function findStem(info: StemsInfo | null | undefined, name: StemName): StemFile | undefined {
  return info?.stems.find((s) => s.name === name)
}

/** True when all four mixer stems are available. */
export function mixerReady(info: StemsInfo | null | undefined): boolean {
  return info?.status === 'ready' && MIXER_STEMS.every((n) => findStem(info, n))
}

/** What this device can offer for these stems: four faders, or (Android without the 8-channel file) just karaoke. */
export function mixerKind(info: StemsInfo | null | undefined, native: boolean): 'mixer' | 'karaoke' {
  return !native || (mixerReady(info) && Boolean(info?.mixUrl)) ? 'mixer' : 'karaoke'
}

/** True when the karaoke switch can work: it only needs the instrumental. */
export function karaokeReady(info: StemsInfo | null | undefined): boolean {
  return info?.status === 'ready' && findStem(info, 'instrumental') !== undefined
}

function withParams(url: string, params: Record<string, string>): string {
  const sep = url.includes('?') ? '&' : '?'
  return url + sep + new URLSearchParams(params).toString()
}

/** Download link of one stem (server sends Content-Disposition: attachment). */
export function stemDownloadUrl(file: StemFile, format: StemFormat): string {
  const params: Record<string, string> = { dl: '1' }
  if (format !== 'flac') params.format = format
  return withParams(file.url, params)
}

/** Playback URL of a stem in a streaming-friendly format. */
export function stemPlayUrl(file: StemFile): string {
  return file.url
}

export function zipDownloadUrl(info: StemsInfo, format: StemFormat): string | null {
  return info.zipUrl ? withParams(info.zipUrl, { format }) : null
}

/** "128" / "127.5" - integer BPMs are shown without decimals. */
export function formatBpm(bpm: number | null | undefined): string | null {
  if (bpm === null || bpm === undefined || !Number.isFinite(bpm) || bpm <= 0) return null
  return Math.abs(bpm - Math.round(bpm)) < 0.05 ? String(Math.round(bpm)) : bpm.toFixed(1)
}

/** "128 BPM · A minor · 8A" (any part may be missing). */
export function djBadges(dj: StemsInfo['dj']): { bpm: string | null; key: string | null; camelot: string | null } {
  return { bpm: formatBpm(dj?.bpm), key: dj?.key ?? null, camelot: dj?.camelot ?? null }
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const mb = bytes / (1024 * 1024)
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

/** Poll interval while a job is running: quick at first, slower for long jobs. */
export function pollDelayMs(attempt: number): number {
  return attempt < 10 ? 1500 : attempt < 40 ? 3000 : 6000
}
