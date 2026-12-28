import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const svc = vi.hoisted(() => ({
  window: null as null | { setBackdrop: ReturnType<typeof vi.fn> },
  kind: 'web'
}))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    get platform() {
      return { kind: svc.kind, hostedOrigin: null, window: svc.window }
    },
    getEngine: () => null,
    usePlayer: create(() => ({ status: 'playing', queue: { items: [] as unknown[], index: 0 } })),
    useConnect: create(() => ({ remote: null }))
  }
})
vi.mock('@/player/queue', () => ({ currentItem: (q: { items: unknown[]; index: number }) => q.items[q.index] ?? null }))

import { useClearGlass } from '@/hooks/useClearGlass'
import { useTheme } from '@/hooks/useTheme'
import { ClearBackdrop } from '@/components/ClearBackdrop'
import { ClearGlassPanel, ThemeMock } from '@/pages/ClearGlassSettings'
import { ThemePicker } from '@/pages/ThemePicker'
import { useSettings } from '@/store/settings'
import { useUi } from '@/store/ui'
import { usePlayer } from '@/services'

const setArtwork = (artwork: { url: string; width: number }[]): void =>
  usePlayer.setState({ queue: { items: artwork.length ? [{ track: { artwork } }] : [], index: 0 } } as never)

type MqState = { dark: boolean; reducedTransparency: boolean }
const mq: MqState = { dark: true, reducedTransparency: false }
const listeners = new Set<() => void>()

function stubMatchMedia(): void {
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      if (q.includes('prefers-color-scheme: dark')) return mq.dark
      if (q.includes('prefers-reduced-transparency')) return mq.reducedTransparency
      return false
    },
    media: q,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l)
  }))
}
const root = (): HTMLElement => document.documentElement

beforeEach(() => {
  mq.dark = true
  mq.reducedTransparency = false
  listeners.clear()
  svc.window = null
  svc.kind = 'web'
  setArtwork([])
  stubMatchMedia()
  useSettings.getState().reset()
  useSettings.getState().update({ theme: 'clear' })
})
afterEach(() => {
  vi.unstubAllGlobals()
  for (const a of ['data-cg-scheme', 'data-cg-solid', 'data-cg-native', 'data-cg-android', 'data-theme']) root().removeAttribute(a)
})

describe('useClearGlass: token switching', () => {
  it('publishes scheme, solid flag, transparency and blur on <html>', () => {
    useSettings.getState().updateClear({ transparency: 80 })
    renderHook(() => useClearGlass())
    expect(root().getAttribute('data-cg-scheme')).toBe('dark')
    expect(root().getAttribute('data-cg-solid')).toBe('false')
    expect(root().style.getPropertyValue('--cg-t')).toBe('0.8')
    expect(root().style.getPropertyValue('--cg-blur')).toBe('12px')
  })

  it('follows the system scheme and reacts to a change; an explicit choice wins', () => {
    mq.dark = false
    renderHook(() => useClearGlass())
    expect(root().getAttribute('data-cg-scheme')).toBe('light')
    act(() => {
      mq.dark = true
      listeners.forEach((l) => l())
    })
    expect(root().getAttribute('data-cg-scheme')).toBe('dark')
    act(() => useSettings.getState().updateClear({ scheme: 'light' }))
    expect(root().getAttribute('data-cg-scheme')).toBe('light')
  })

  it('switches light <-> dark live from the settings', () => {
    renderHook(() => useClearGlass())
    act(() => useSettings.getState().updateClear({ scheme: 'light' }))
    expect(root().getAttribute('data-cg-scheme')).toBe('light')
    act(() => useSettings.getState().updateClear({ scheme: 'dark' }))
    expect(root().getAttribute('data-cg-scheme')).toBe('dark')
  })

  it('removes every Clear Glass attribute when another theme is chosen (Midnight Glass untouched)', () => {
    renderHook(() => useClearGlass())
    act(() => useSettings.getState().update({ theme: 'glass' }))
    expect(root().hasAttribute('data-cg-scheme')).toBe(false)
    expect(root().style.getPropertyValue('--cg-t')).toBe('')
  })

  it('useTheme sets data-theme="clear"', () => {
    renderHook(() => useTheme())
    expect(root().getAttribute('data-theme')).toBe('clear')
  })

  it('uses a lighter blur on Android', () => {
    svc.kind = 'android'
    renderHook(() => useClearGlass())
    expect(root().style.getPropertyValue('--cg-blur')).toBe('8px')
    expect(root().getAttribute('data-cg-android')).toBe('true')
  })
})

describe('useClearGlass: reduce transparency fallback', () => {
  it('the in-app toggle gives opaque, unblurred surfaces', () => {
    useSettings.getState().updateClear({ reduceTransparency: true, transparency: 100 })
    renderHook(() => useClearGlass())
    expect(root().getAttribute('data-cg-solid')).toBe('true')
    expect(root().style.getPropertyValue('--cg-t')).toBe('0')
    expect(root().style.getPropertyValue('--cg-blur')).toBe('0px')
  })

  it('honours prefers-reduced-transparency', () => {
    mq.reducedTransparency = true
    renderHook(() => useClearGlass())
    expect(root().getAttribute('data-cg-solid')).toBe('true')
  })

  it('goes solid on low-end hardware', () => {
    vi.stubGlobal('navigator', { ...navigator, hardwareConcurrency: 2 })
    renderHook(() => useClearGlass())
    expect(root().getAttribute('data-cg-solid')).toBe('true')
  })
})

describe('useClearGlass: native window material (Electron)', () => {
  it('asks the main process for acrylic and marks the backdrop native', async () => {
    svc.window = { setBackdrop: vi.fn().mockResolvedValue({ material: 'acrylic', needsRestart: false }) }
    renderHook(() => useClearGlass())
    await act(async () => {})
    expect(svc.window.setBackdrop).toHaveBeenCalledWith({ enabled: true, scheme: 'system' })
    expect(root().getAttribute('data-cg-native')).toBe('true')
  })

  it('releases the material when the theme changes, and in solid mode', async () => {
    svc.window = { setBackdrop: vi.fn().mockResolvedValue({ material: 'none', needsRestart: false }) }
    renderHook(() => useClearGlass())
    await act(async () => {})
    await act(async () => useSettings.getState().update({ theme: 'glass' }))
    expect(svc.window.setBackdrop).toHaveBeenLastCalledWith({ enabled: false, scheme: 'system' })
    await act(async () => {
      useSettings.getState().update({ theme: 'clear' })
      useSettings.getState().updateClear({ reduceTransparency: true })
    })
    expect(svc.window.setBackdrop).toHaveBeenLastCalledWith({ enabled: false, scheme: 'system' })
  })

  it('stays on the in-app backdrop when the OS offers no material (Windows 10, Linux)', async () => {
    svc.window = { setBackdrop: vi.fn().mockResolvedValue({ material: 'none', needsRestart: false }) }
    renderHook(() => useClearGlass())
    await act(async () => {})
    expect(root().getAttribute('data-cg-native')).toBe('false')
  })
})

describe('ClearBackdrop', () => {
  it('renders only for the Clear Glass theme', () => {
    useSettings.getState().update({ theme: 'glass' })
    const { rerender } = render(<ClearBackdrop />)
    expect(screen.queryByTestId('clear-backdrop')).toBeNull()
    act(() => useSettings.getState().update({ theme: 'clear' }))
    rerender(<ClearBackdrop />)
    expect(screen.getByTestId('clear-backdrop')).toBeInTheDocument()
  })

  it('shows the built-in ribbons when no cover is playing, and the artwork once there is one', () => {
    const { rerender } = render(<ClearBackdrop />)
    expect(screen.getByTestId('clear-backdrop')).toHaveAttribute('data-wallpaper', 'cover')
    expect(document.querySelector('.cg-wp-fill')).not.toBeNull()
    act(() => setArtwork([{ url: 'https://img.test/a.jpg', width: 300 }]))
    rerender(<ClearBackdrop />)
    expect(document.querySelector('img.cg-wp-cover')).toHaveAttribute('src', 'https://img.test/a.jpg')
    expect(document.querySelector('.cg-wp-fill')).toBeNull()
  })

  it('uses a chosen built-in wallpaper instead of the artwork', () => {
    setArtwork([{ url: 'https://img.test/a.jpg', width: 300 }])
    useSettings.getState().updateClear({ wallpaper: 'ocean' })
    render(<ClearBackdrop />)
    expect(screen.getByTestId('clear-backdrop')).toHaveAttribute('data-wallpaper', 'ocean')
    expect(document.querySelector('img.cg-wp-cover')).toBeNull()
    expect((document.querySelector('.cg-wp-fill') as HTMLElement).style.background).toContain('gradient')
  })

  it('adds the accent-coloured beat glow unless it is disabled or motion is reduced', () => {
    useSettings.getState().update({ motion: 'full' })
    const { rerender } = render(<ClearBackdrop />)
    expect(screen.getByTestId('cg-beat-glow')).toBeInTheDocument()
    act(() => useSettings.getState().updateClear({ beatGlow: false }))
    rerender(<ClearBackdrop />)
    expect(screen.queryByTestId('cg-beat-glow')).toBeNull()
    act(() => {
      useSettings.getState().updateClear({ beatGlow: true })
      useSettings.getState().update({ motion: 'reduced' })
    })
    rerender(<ClearBackdrop />)
    expect(screen.queryByTestId('cg-beat-glow')).toBeNull()
  })

  it('leaves the beat glow still under the fullscreen player, which covers it', () => {
    useSettings.getState().update({ motion: 'full' })
    act(() => useUi.getState().setFullscreen(true))
    const frames = vi.spyOn(window, 'requestAnimationFrame')
    const { unmount } = render(<ClearBackdrop />)
    expect(screen.getByTestId('cg-beat-glow')).toBeInTheDocument()
    expect(frames).not.toHaveBeenCalled()
    act(() => useUi.getState().setFullscreen(false))
    expect(frames).toHaveBeenCalled()
    unmount()
    frames.mockRestore()
  })

  it('keeps the veil light over a dark wallpaper (RustyFiles-thin) and denser over a bright one', () => {
    useSettings.getState().updateClear({ wallpaper: 'ribbon', scheme: 'dark', beatGlow: false })
    const { rerender } = render(<ClearBackdrop />)
    const alpha = (): number => Number(/,\s*([\d.]+)\)/.exec((document.querySelector('.cg-scrim') as HTMLElement).style.background)?.[1])
    const dark = alpha()
    act(() => useSettings.getState().updateClear({ wallpaper: 'dawn' }))
    rerender(<ClearBackdrop />)
    expect(dark).toBeLessThanOrEqual(0.15)
    expect(alpha()).toBeGreaterThan(dark)
  })
})

describe('Settings: Clear Glass options', () => {
  it('changes the scheme from the segmented control', async () => {
    render(<ClearGlassPanel />)
    await userEvent.click(screen.getByRole('radio', { name: 'Light' }))
    expect(useSettings.getState().clear.scheme).toBe('light')
    await userEvent.click(screen.getByRole('radio', { name: 'System' }))
    expect(useSettings.getState().clear.scheme).toBe('system')
  })

  it('moves the transparency slider (0-100 %) and shows the value', () => {
    render(<ClearGlassPanel />)
    const slider = screen.getByRole('slider', { name: 'Transparency' }) as HTMLInputElement
    expect(slider).toHaveAttribute('min', '0')
    expect(slider).toHaveAttribute('max', '100')
    act(() => useSettings.getState().updateClear({ transparency: 35 }))
    expect(slider.value).toBe('35')
    expect(screen.getByText('35 %')).toBeInTheDocument()
  })

  it('toggles "Reduce transparency" and disables the slider while it is on', async () => {
    render(<ClearGlassPanel />)
    await userEvent.click(screen.getByRole('switch', { name: 'Reduce transparency' }))
    expect(useSettings.getState().clear.reduceTransparency).toBe(true)
    expect(screen.getByRole('slider', { name: 'Transparency' })).toBeDisabled()
  })

  it('picks the wallpaper: current artwork or a built-in one', async () => {
    render(<ClearGlassPanel />)
    expect(screen.getByRole('radio', { name: 'Current artwork' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByRole('radio', { name: 'Lilac haze' }))
    expect(useSettings.getState().clear.wallpaper).toBe('lilac')
    expect(screen.getByRole('radio', { name: 'Lilac haze' })).toHaveAttribute('aria-checked', 'true')
  })

  it('toggles the accent source', async () => {
    render(<ClearGlassPanel />)
    // On by default: the accent follows the cover; the switch turns it off (lilac).
    expect(useSettings.getState().clear.accentFromCover).toBe(true)
    await userEvent.click(screen.getByRole('switch', { name: 'Accent from the artwork' }))
    expect(useSettings.getState().clear.accentFromCover).toBe(false)
  })

  it('toggles the beat glow', async () => {
    render(<ClearGlassPanel />)
    expect(useSettings.getState().clear.beatGlow).toBe(true)
    await userEvent.click(screen.getByRole('switch', { name: 'Beat glow (artwork colour)' }))
    expect(useSettings.getState().clear.beatGlow).toBe(false)
  })

  it('renders the three theme preview mock cards without crashing', () => {
    const { container } = render(
      <>
        <ThemeMock variant="midnight" />
        <ThemeMock variant="clear-light" selected />
        <ThemeMock variant="clear-dark" />
      </>
    )
    expect(container.querySelectorAll('span[aria-hidden]').length).toBeGreaterThanOrEqual(3)
  })
})

describe('Settings: theme picker', () => {
  const setup = (value: 'glass' | 'clear', clearScheme: 'light' | 'dark') => {
    const onChange = vi.fn()
    const onPickClear = vi.fn()
    render(<ThemePicker value={value} clearScheme={clearScheme} accentRgb="255 122 92" onChange={onChange} onPickClear={onPickClear} />)
    return { onChange, onPickClear }
  }

  it('shows live mock cards for Midnight Glass and Clear Glass light / dark', () => {
    setup('glass', 'dark')
    expect(screen.getByRole('radio', { name: 'Midnight Glass' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Clear Glass · Light' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: 'Clear Glass · Dark' })).toHaveAttribute('aria-checked', 'false')
  })

  it('selecting a Clear Glass card picks the theme with that scheme', async () => {
    const { onPickClear, onChange } = setup('glass', 'dark')
    await userEvent.click(screen.getByRole('radio', { name: 'Clear Glass · Light' }))
    expect(onPickClear).toHaveBeenCalledWith('light')
    await userEvent.click(screen.getByRole('radio', { name: 'Midnight Glass' }))
    expect(onChange).toHaveBeenCalledWith('glass')
  })

  it('marks only the active Clear Glass look as selected', () => {
    setup('clear', 'light')
    expect(screen.getByRole('radio', { name: 'Clear Glass · Light' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'Clear Glass · Dark' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: 'Midnight Glass' })).toHaveAttribute('aria-checked', 'false')
  })
})
