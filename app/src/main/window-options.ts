import type { BrowserWindowConstructorOptions } from 'electron'
import type { BackdropRequest, NativeMaterial } from '../shared/ipc'

/** Windows 11 22H2: first build where `backgroundMaterial` (DWM system backdrop) exists. */
export const WIN_MATERIAL_BUILD = 22621

/** The solid colour behind the window when no OS material is used (Midnight Glass base). */
export const SOLID_BACKGROUND = '#070a12'

/** Build number from `os.release()` ("10.0.22631" -> 22631); 0 when unknown / not Windows. */
export function windowsBuild(release: string): number {
  const m = /^\d+\.\d+\.(\d+)/.exec(release)
  return m ? Number(m[1]) : 0
}

/**
 * Materials to try, best first:
 *  - Windows 11 22H2+: acrylic, then mica as a fallback (e.g. a driver / policy refuses acrylic)
 *  - macOS: vibrancy ('under-window')
 *  - Windows 10 / old 11, Linux: none (no compositor guarantees; the renderer paints its own backdrop)
 */
export function materialCandidates(platform: string, release: string): NativeMaterial[] {
  if (platform === 'win32') return windowsBuild(release) >= WIN_MATERIAL_BUILD ? ['acrylic', 'mica'] : []
  if (platform === 'darwin') return ['vibrancy']
  return []
}

/**
 * BrowserWindow options that depend on the backdrop. Deliberately NOT `transparent: true`: on Windows a
 * transparent frameless window loses native resize, maximize and Snap Layouts; `backgroundMaterial` with a
 * fully transparent `backgroundColor` keeps all three while letting DWM paint the material under the page.
 */
export function backdropOptions(material: NativeMaterial): Partial<BrowserWindowConstructorOptions> {
  switch (material) {
    case 'acrylic':
    case 'mica':
      return { backgroundMaterial: material, backgroundColor: '#00000000' }
    case 'vibrancy':
      return { vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000' }
    default:
      return { backgroundColor: SOLID_BACKGROUND }
  }
}

export interface WindowOptionsInput {
  platform: string
  release: string
  /** The saved Clear Glass choice (see backdrop-pref.ts). */
  backdrop: BackdropRequest
  bounds: { width: number; height: number; x?: number; y?: number }
  icon: string
  preload: string
  devTools: boolean
}

/** All BrowserWindow options for the main window, including the material chosen for this platform + theme. */
export function buildWindowOptions(i: WindowOptionsInput): BrowserWindowConstructorOptions {
  const material = i.backdrop.enabled ? (materialCandidates(i.platform, i.release)[0] ?? 'none') : 'none'
  return {
    width: i.bounds.width,
    height: i.bounds.height,
    x: i.bounds.x,
    y: i.bounds.y,
    minWidth: 880,
    minHeight: 600,
    show: false,
    frame: false,
    title: 'Nocturne',
    icon: i.icon,
    autoHideMenuBar: true,
    ...backdropOptions(material),
    webPreferences: {
      preload: i.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      spellcheck: false,
      devTools: i.devTools
    }
  }
}

/** The subset of BrowserWindow / nativeTheme the runtime switch touches (injectable for tests). */
export interface BackdropTarget {
  setBackgroundMaterial?(m: 'auto' | 'none' | 'mica' | 'acrylic' | 'tabbed'): void
  setVibrancy?(v: 'under-window' | null, opts?: { animationDuration?: number }): void
  setBackgroundColor(c: string): void
}

/**
 * Applies `req` to a live window, trying each candidate material in order. Returns what was applied;
 * `needsRestart` is set when nothing worked although the platform should support it (e.g. a DWM quirk), so
 * the renderer can ask the user to reopen the app.
 */
export function applyBackdrop(win: BackdropTarget, platform: string, release: string, req: BackdropRequest): { material: NativeMaterial; needsRestart: boolean } {
  const candidates = materialCandidates(platform, release)
  const reset = (): void => {
    try {
      if (platform === 'win32') win.setBackgroundMaterial?.('none')
      if (platform === 'darwin') win.setVibrancy?.(null)
    } catch {
      /* nothing to reset */
    }
    win.setBackgroundColor(SOLID_BACKGROUND)
  }
  if (!req.enabled || candidates.length === 0) {
    reset()
    return { material: 'none', needsRestart: false }
  }
  for (const material of candidates) {
    try {
      if (material === 'vibrancy') win.setVibrancy?.('under-window')
      else win.setBackgroundMaterial?.(material)
      win.setBackgroundColor('#00000000')
      return { material, needsRestart: false }
    } catch {
      /* try the next one */
    }
  }
  reset()
  return { material: 'none', needsRestart: true }
}
