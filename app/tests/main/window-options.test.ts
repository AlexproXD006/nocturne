// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SOLID_BACKGROUND,
  applyBackdrop,
  backdropOptions,
  buildWindowOptions,
  materialCandidates,
  windowsBuild,
  type BackdropTarget,
  type WindowOptionsInput
} from '../../src/main/window-options'
import { DEFAULT_BACKDROP, loadBackdrop, parseBackdropRequest, saveBackdrop } from '../../src/main/backdrop-pref'

const WIN11 = '10.0.22631'
const WIN10 = '10.0.19045'
const WIN11_21H2 = '10.0.22000'

const base = (over: Partial<WindowOptionsInput> = {}): WindowOptionsInput => ({
  platform: 'win32',
  release: WIN11,
  backdrop: { enabled: true, scheme: 'system' },
  bounds: { width: 1280, height: 820, x: 10, y: 20 },
  icon: 'icon.png',
  preload: 'preload.cjs',
  devTools: false,
  ...over
})

describe('windowsBuild', () => {
  it('reads the build number from os.release()', () => {
    expect(windowsBuild('10.0.22631')).toBe(22631)
    expect(windowsBuild('10.0.19045')).toBe(19045)
    expect(windowsBuild('6.8.0-generic')).toBe(0)
    expect(windowsBuild('')).toBe(0)
  })
})

describe('materialCandidates', () => {
  it('Windows 11 22H2+: acrylic, then mica', () => expect(materialCandidates('win32', WIN11)).toEqual(['acrylic', 'mica']))
  it('Windows 10 and Windows 11 21H2: no material (in-app backdrop)', () => {
    expect(materialCandidates('win32', WIN10)).toEqual([])
    expect(materialCandidates('win32', WIN11_21H2)).toEqual([])
  })
  it('macOS: vibrancy; Linux: none', () => {
    expect(materialCandidates('darwin', '23.0.0')).toEqual(['vibrancy'])
    expect(materialCandidates('linux', '6.8.0')).toEqual([])
  })
})

describe('buildWindowOptions', () => {
  it('Windows 11 + Clear Glass: acrylic, transparent background, frameless, NOT transparent (keeps resize / snap)', () => {
    const o = buildWindowOptions(base())
    expect(o.backgroundMaterial).toBe('acrylic')
    expect(o.backgroundColor).toBe('#00000000')
    expect(o.frame).toBe(false)
    expect(o.transparent).toBeUndefined()
    expect(o.resizable).toBeUndefined()
    expect(o.minWidth).toBe(880)
    expect(o.x).toBe(10)
  })
  it('Windows 11 with another theme: solid background, no material', () => {
    const o = buildWindowOptions(base({ backdrop: { enabled: false, scheme: 'system' } }))
    expect(o.backgroundMaterial).toBeUndefined()
    expect(o.backgroundColor).toBe(SOLID_BACKGROUND)
  })
  it('Windows 10: never a material, even for Clear Glass', () => {
    const o = buildWindowOptions(base({ release: WIN10 }))
    expect(o.backgroundMaterial).toBeUndefined()
    expect(o.backgroundColor).toBe(SOLID_BACKGROUND)
  })
  it('macOS: under-window vibrancy kept active', () => {
    const o = buildWindowOptions(base({ platform: 'darwin', release: '23.1.0' }))
    expect(o.vibrancy).toBe('under-window')
    expect(o.visualEffectState).toBe('active')
    expect(o.backgroundColor).toBe('#00000000')
  })
  it('Linux: in-app backdrop only', () => {
    const o = buildWindowOptions(base({ platform: 'linux', release: '6.8.0' }))
    expect(o.vibrancy).toBeUndefined()
    expect(o.backgroundMaterial).toBeUndefined()
  })
  it('keeps the hardened web preferences', () => {
    const wp = buildWindowOptions(base({ devTools: true })).webPreferences!
    expect(wp).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, devTools: true, preload: 'preload.cjs' })
  })
  it('backdropOptions maps each material', () => {
    expect(backdropOptions('mica')).toEqual({ backgroundMaterial: 'mica', backgroundColor: '#00000000' })
    expect(backdropOptions('none')).toEqual({ backgroundColor: SOLID_BACKGROUND })
  })
})

function fakeWin(over: Partial<BackdropTarget> = {}): BackdropTarget & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    setBackgroundMaterial: vi.fn((m) => void calls.push(`material:${m}`)),
    setVibrancy: vi.fn((v) => void calls.push(`vibrancy:${v}`)),
    setBackgroundColor: vi.fn((c) => void calls.push(`bg:${c}`)),
    ...over
  }
}

describe('applyBackdrop (live switch)', () => {
  it('turns acrylic on at runtime without a restart', () => {
    const w = fakeWin()
    expect(applyBackdrop(w, 'win32', WIN11, { enabled: true, scheme: 'dark' })).toEqual({ material: 'acrylic', needsRestart: false })
    expect(w.calls).toEqual(['material:acrylic', 'bg:#00000000'])
  })
  it('falls back to mica when acrylic is refused', () => {
    const w = fakeWin({
      setBackgroundMaterial: vi.fn((m) => {
        if (m === 'acrylic') throw new Error('unsupported')
      })
    })
    expect(applyBackdrop(w, 'win32', WIN11, { enabled: true, scheme: 'light' }).material).toBe('mica')
  })
  it('asks for a restart when every material fails on a capable platform', () => {
    const w = fakeWin({
      setBackgroundMaterial: vi.fn(() => {
        throw new Error('nope')
      })
    })
    expect(applyBackdrop(w, 'win32', WIN11, { enabled: true, scheme: 'dark' })).toEqual({ material: 'none', needsRestart: true })
    expect(w.setBackgroundColor).toHaveBeenLastCalledWith(SOLID_BACKGROUND)
  })
  it('switches the material off again when the theme changes', () => {
    const w = fakeWin()
    expect(applyBackdrop(w, 'win32', WIN11, { enabled: false, scheme: 'system' })).toEqual({ material: 'none', needsRestart: false })
    expect(w.calls).toEqual(['material:none', `bg:${SOLID_BACKGROUND}`])
  })
  it('macOS uses vibrancy and clears it again', () => {
    const w = fakeWin()
    expect(applyBackdrop(w, 'darwin', '23.0.0', { enabled: true, scheme: 'system' }).material).toBe('vibrancy')
    const off = fakeWin()
    applyBackdrop(off, 'darwin', '23.0.0', { enabled: false, scheme: 'system' })
    expect(off.calls[0]).toBe('vibrancy:null')
  })
  it('Windows 10 / Linux: nothing to apply, the renderer paints its own backdrop', () => {
    expect(applyBackdrop(fakeWin(), 'win32', WIN10, { enabled: true, scheme: 'dark' })).toEqual({ material: 'none', needsRestart: false })
    expect(applyBackdrop(fakeWin(), 'linux', '6.8.0', { enabled: true, scheme: 'dark' })).toEqual({ material: 'none', needsRestart: false })
  })
})

describe('backdrop preference file', () => {
  let dir = ''
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))

  it('validates untrusted input', () => {
    expect(parseBackdropRequest({ enabled: true, scheme: 'light' })).toEqual({ enabled: true, scheme: 'light' })
    expect(parseBackdropRequest({ enabled: 'yes', scheme: 'neon' })).toEqual({ enabled: false, scheme: 'system' })
    expect(parseBackdropRequest(null)).toEqual(DEFAULT_BACKDROP)
  })
  it('round-trips and falls back to the default on a missing or corrupt file', () => {
    dir = mkdtempSync(join(tmpdir(), 'nocturne-bd-'))
    const f = join(dir, 'window-backdrop.json')
    expect(loadBackdrop(f)).toEqual(DEFAULT_BACKDROP)
    saveBackdrop(f, { enabled: true, scheme: 'dark' })
    expect(loadBackdrop(f)).toEqual({ enabled: true, scheme: 'dark' })
    writeFileSync(f, '{nope')
    expect(loadBackdrop(f)).toEqual(DEFAULT_BACKDROP)
  })
})
