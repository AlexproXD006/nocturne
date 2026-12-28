import { create } from 'zustand'
import { readJson, writeJson } from '../lib/storage'
import { isLanguagePref, setLanguagePref, type LanguagePref, type MessageKey } from '../i18n'
import { DEFAULT_CLEAR, sanitizeClear, type ClearGlassSettings } from '../lib/clearGlass'
import { applyAdaptivePatch, DEFAULT_ADAPTIVE, sanitizeAdaptive, type AdaptiveSettings } from '../lib/adaptive'

export type { AdaptiveSettings } from '../lib/adaptive'
export type { ClearGlassSettings } from '../lib/clearGlass'

export type VisualizerStyle = 'none' | 'aurora' | 'spectrum' | 'minimal'

export const VISUALIZERS: { id: VisualizerStyle; labelKey: MessageKey }[] = [
  { id: 'none', labelKey: 'set.vis.none' },
  { id: 'aurora', labelKey: 'set.vis.aurora' },
  { id: 'spectrum', labelKey: 'set.vis.spectrum' },
  { id: 'minimal', labelKey: 'set.vis.minimal' }
]
export type MotionPref = 'system' | 'reduced' | 'full'
export type ThemeId =
  | 'nocturne'
  | 'glass27'
  | 'glass'
  | 'clear'
  | 'dark'
  | 'adaptive'
  | 'oled'
  | 'dim'
  | 'midnight'
  | 'dracula'
  | 'nord'
  | 'tokyonight'
  | 'catppuccin'
  | 'rosepine'
  | 'gruvbox'
export type AccentPresetId = 'coral' | 'purple' | 'blue' | 'green' | 'pink' | 'amber' | 'teal' | 'iris' | 'moon'
/** 'adaptive' follows the dominant color of the current track's artwork (the original behavior). */
export type AccentId = 'adaptive' | AccentPresetId

/** Selectable interface themes, in display order. */
export const THEMES: { id: ThemeId; labelKey: MessageKey }[] = [
  { id: 'nocturne', labelKey: 'theme.nocturne' },
  { id: 'glass27', labelKey: 'theme.glass27' },
  { id: 'glass', labelKey: 'theme.glass' },
  { id: 'clear', labelKey: 'theme.clear' },
  { id: 'dark', labelKey: 'theme.dark' },
  { id: 'adaptive', labelKey: 'theme.adaptive' },
  { id: 'oled', labelKey: 'theme.oled' },
  { id: 'dim', labelKey: 'theme.dim' },
  { id: 'midnight', labelKey: 'theme.midnight' },
  { id: 'dracula', labelKey: 'theme.dracula' },
  { id: 'nord', labelKey: 'theme.nord' },
  { id: 'tokyonight', labelKey: 'theme.tokyonight' },
  { id: 'catppuccin', labelKey: 'theme.catppuccin' },
  { id: 'rosepine', labelKey: 'theme.rosepine' },
  { id: 'gruvbox', labelKey: 'theme.gruvbox' }
]

/** Accent presets. `rgb` is a space-separated "R G B" string for --accent-rgb. */
export const ACCENTS: Record<AccentPresetId, { labelKey: MessageKey; rgb: string }> = {
  moon: { labelKey: 'accent.moon', rgb: '143 178 255' },
  coral: { labelKey: 'accent.coral', rgb: '255 122 92' },
  purple: { labelKey: 'accent.purple', rgb: '189 147 249' },
  blue: { labelKey: 'accent.blue', rgb: '122 162 247' },
  green: { labelKey: 'accent.green', rgb: '74 222 128' },
  pink: { labelKey: 'accent.pink', rgb: '255 121 198' },
  amber: { labelKey: 'accent.amber', rgb: '250 189 47' },
  teal: { labelKey: 'accent.teal', rgb: '136 192 208' },
  iris: { labelKey: 'accent.iris', rgb: '196 167 231' }
}

/** The fixed "R G B" for a preset accent, or null for 'adaptive' (artwork-driven). */
export function accentRgb(id: AccentId): string | null {
  return id === 'adaptive' ? null : ACCENTS[id].rgb
}

export interface Settings {
  /** Seconds of crossfade between tracks. 0 = gapless. */
  crossfade: number
  visualizer: VisualizerStyle
  motion: MotionPref
  lyrics: boolean
  volume: number
  muted: boolean
  theme: ThemeId
  accent: AccentId
  /** Adaptive theme background options (see lib/adaptive.ts). */
  adaptive: AdaptiveSettings
  /** Clear Glass theme options (scheme, transparency, wallpaper; see lib/clearGlass.ts). */
  clear: ClearGlassSettings
  /** UI language: 'system' follows the browser/OS language list. */
  language: LanguagePref
  /** Autoplay: when the queue ends, keep playing similar songs from the library. */
  autoplay: boolean
  /** Every song at the same volume. */
  levelling: boolean
  /** Mix each song into the next by tempo and key. */
  automix: boolean
  /** Android: show the current synced lyric line as the subtitle in the car / system controls. */
  lyricsInCar: boolean
  /** Custom Nocturne Connect name for this device ('' = automatic, e.g. "PC (Windows)"). */
  deviceName: string
  /** Errors of the app go to the administrators by themselves; otherwise it asks. */
  errorReports: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  crossfade: 0,
  visualizer: 'none',
  motion: 'system',
  lyrics: true,
  volume: 0.8,
  muted: false,
  theme: 'nocturne',
  accent: 'moon',
  adaptive: DEFAULT_ADAPTIVE,
  clear: DEFAULT_CLEAR,
  language: 'system',
  autoplay: true,
  levelling: true,
  automix: false,
  lyricsInCar: false,
  deviceName: '',
  errorReports: false
}

const KEY = 'nocturne.settings.v1'
/** Set once the 2.0 default look has been given to this device (a later choice of Midnight Glass sticks). */
const LOOK_MIGRATION_KEY = 'nocturne.theme-migrated.v200'

/**
 * 2.0 made "Nocturne" the default theme. A saved 'glass' was the old default or an explicit pick we cannot tell
 * apart, so it moves exactly once, with what goes with it (accent, still background) unless something else had been chosen; every other saved
 * theme is left alone. ('dark' too: 1.1.0 already moved those who had not chosen it.)
 */
export function migrateTheme(s: Settings, alreadyMigrated: boolean): Settings {
  if (alreadyMigrated || s.theme !== 'glass') return s
  return { ...s, theme: 'nocturne', accent: s.accent === 'adaptive' ? 'moon' : s.accent, visualizer: s.visualizer === 'aurora' ? 'none' : s.visualizer }
}

function loadInitial(): Settings {
  const saved = readJson<unknown>(KEY, null)
  const loaded = sanitizeSettings(saved ?? {})
  if (readJson<unknown>(LOOK_MIGRATION_KEY, false) === true) return loaded
  const next = migrateTheme(loaded, false)
  writeJson(LOOK_MIGRATION_KEY, true)
  if (next !== loaded) writeJson(KEY, next)
  return next
}

export function sanitizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Settings, unknown>>
  const num = (v: unknown, min: number, max: number, d: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d
  return {
    crossfade: Math.round(num(r.crossfade, 0, 12, DEFAULT_SETTINGS.crossfade)),
    visualizer: VISUALIZERS.some((v) => v.id === r.visualizer) ? (r.visualizer as VisualizerStyle) : DEFAULT_SETTINGS.visualizer,
    motion: r.motion === 'reduced' || r.motion === 'full' || r.motion === 'system' ? r.motion : DEFAULT_SETTINGS.motion,
    lyrics: typeof r.lyrics === 'boolean' ? r.lyrics : DEFAULT_SETTINGS.lyrics,
    volume: num(r.volume, 0, 1, DEFAULT_SETTINGS.volume),
    muted: typeof r.muted === 'boolean' ? r.muted : DEFAULT_SETTINGS.muted,
    theme: THEMES.some((t) => t.id === r.theme) ? (r.theme as ThemeId) : DEFAULT_SETTINGS.theme,
    accent:
      r.accent === 'adaptive' || (typeof r.accent === 'string' && r.accent in ACCENTS) ? (r.accent as AccentId) : DEFAULT_SETTINGS.accent,
    adaptive: sanitizeAdaptive(r.adaptive),
    // Settings saved before 1.1.6 have no `clear`: defaults apply and the theme stays whatever it was.
    clear: sanitizeClear(r.clear),
    // Migration: settings saved before i18n have no language and default to following the system.
    language: isLanguagePref(r.language) ? r.language : DEFAULT_SETTINGS.language,
    autoplay: typeof r.autoplay === 'boolean' ? r.autoplay : DEFAULT_SETTINGS.autoplay,
    levelling: typeof r.levelling === 'boolean' ? r.levelling : DEFAULT_SETTINGS.levelling,
    automix: typeof r.automix === 'boolean' ? r.automix : DEFAULT_SETTINGS.automix,
    lyricsInCar: typeof r.lyricsInCar === 'boolean' ? r.lyricsInCar : DEFAULT_SETTINGS.lyricsInCar,
    deviceName: typeof r.deviceName === 'string' ? r.deviceName.trim().slice(0, 80) : DEFAULT_SETTINGS.deviceName,
    errorReports: typeof r.errorReports === 'boolean' ? r.errorReports : DEFAULT_SETTINGS.errorReports
  }
}

interface SettingsStore extends Settings {
  update(patch: Partial<Settings>): void
  /** Edits the Adaptive background options; see applyAdaptivePatch for preset handling. */
  updateAdaptive(patch: Partial<AdaptiveSettings>): void
  /** Edits the Clear Glass options (partial patch, re-sanitized). */
  updateClear(patch: Partial<ClearGlassSettings>): void
  reset(): void
}

export const useSettings = create<SettingsStore>((set, get) => ({
  ...loadInitial(),
  update(patch) {
    const prev = get()
    const next = sanitizeSettings({ ...pick(prev), ...patch })
    // sanitizeSettings builds new objects: keep the old ones when equal, so their subscribers do not re-render.
    if (JSON.stringify(next.adaptive) === JSON.stringify(prev.adaptive)) next.adaptive = prev.adaptive
    if (JSON.stringify(next.clear) === JSON.stringify(prev.clear)) next.clear = prev.clear
    set(next)
    writeJson(KEY, next)
    setLanguagePref(next.language)
  },
  updateAdaptive(patch) {
    get().update({ adaptive: applyAdaptivePatch(get().adaptive, patch) })
  },
  updateClear(patch) {
    get().update({ clear: { ...get().clear, ...patch } })
  },
  reset() {
    set(DEFAULT_SETTINGS)
    writeJson(KEY, DEFAULT_SETTINGS)
    setLanguagePref(DEFAULT_SETTINGS.language)
  }
}))

// Apply the saved language (and <html lang>) as soon as the store exists.
setLanguagePref(useSettings.getState().language)

function pick(s: Settings): Settings {
  return {
    crossfade: s.crossfade,
    visualizer: s.visualizer,
    motion: s.motion,
    lyrics: s.lyrics,
    volume: s.volume,
    muted: s.muted,
    theme: s.theme,
    accent: s.accent,
    adaptive: s.adaptive,
    clear: s.clear,
    language: s.language,
    autoplay: s.autoplay,
    levelling: s.levelling,
    automix: s.automix,
    lyricsInCar: s.lyricsInCar,
    deviceName: s.deviceName,
    errorReports: s.errorReports
  }
}

/** Resolves the motion preference against the OS setting. */
export function prefersReducedMotion(pref: MotionPref): boolean {
  if (pref === 'reduced') return true
  if (pref === 'full') return false
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}
