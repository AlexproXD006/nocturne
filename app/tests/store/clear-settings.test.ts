import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, THEMES, sanitizeSettings, useSettings } from '@/store/settings'
import { DEFAULT_CLEAR } from '@/lib/clearGlass'

const KEY = 'nocturne.settings.v1'

beforeEach(() => {
  useSettings.getState().reset()
  localStorage.clear()
})

describe('Clear Glass settings', () => {
  it('is selectable, listed right after Midnight Glass, and Midnight Glass stays the default', () => {
    const ids = THEMES.map((t) => t.id)
    expect(ids.indexOf('clear')).toBe(ids.indexOf('glass') + 1)
    expect(DEFAULT_SETTINGS.theme).toBe('glass')
    expect(DEFAULT_SETTINGS.clear).toEqual(DEFAULT_CLEAR)
    expect(sanitizeSettings({ theme: 'clear' }).theme).toBe('clear')
  })

  it('migrates settings saved before 1.1.6 (no `clear`): defaults are filled in and the theme is untouched', () => {
    expect(sanitizeSettings({ theme: 'glass', accent: 'blue' })).toMatchObject({ theme: 'glass', accent: 'blue', clear: DEFAULT_CLEAR })
    expect(sanitizeSettings({ theme: 'nord', clear: 'garbage' }).clear).toEqual(DEFAULT_CLEAR)
  })

  it('persists the theme and every Clear Glass option across a reload', async () => {
    useSettings.getState().update({ theme: 'clear' })
    useSettings.getState().updateClear({ scheme: 'light', transparency: 85, wallpaper: 'dawn', reduceTransparency: true })
    expect(JSON.parse(localStorage.getItem(KEY)!)).toMatchObject({
      theme: 'clear',
      clear: { scheme: 'light', transparency: 85, wallpaper: 'dawn', reduceTransparency: true }
    })
    vi.resetModules()
    const fresh = (await import('@/store/settings')).useSettings.getState()
    expect(fresh.theme).toBe('clear')
    expect(fresh.clear).toMatchObject({ scheme: 'light', transparency: 85, wallpaper: 'dawn', reduceTransparency: true })
  })

  it('updateClear sanitizes patches (clamps transparency, ignores bad values) and keeps other options', () => {
    const { updateClear } = useSettings.getState()
    updateClear({ transparency: 500 })
    expect(useSettings.getState().clear.transparency).toBe(100)
    updateClear({ wallpaper: 'nope' as never, scheme: 'dark' })
    expect(useSettings.getState().clear).toMatchObject({ wallpaper: 'cover', scheme: 'dark', transparency: 100 })
  })

  it('does not turn a saved "dark" theme into Clear Glass (the 1.1.0 migration still maps it to Midnight Glass)', async () => {
    localStorage.setItem(KEY, JSON.stringify({ theme: 'dark' }))
    vi.resetModules()
    expect((await import('@/store/settings')).useSettings.getState().theme).toBe('glass')
  })

  it('reset restores the Clear Glass defaults', () => {
    useSettings.getState().updateClear({ scheme: 'dark', transparency: 5 })
    useSettings.getState().reset()
    expect(useSettings.getState().clear).toEqual(DEFAULT_CLEAR)
  })
})
