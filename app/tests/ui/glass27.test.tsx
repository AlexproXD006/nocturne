import { render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const gl = vi.hoisted(() => ({ works: false, disposed: 0 }))
vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return {
    platform: { kind: 'web', hostedOrigin: null, window: null },
    getEngine: () => null,
    usePlayer: create(() => ({ status: 'paused', queue: { items: [], index: 0 } })),
    useConnect: create(() => ({ remote: null }))
  }
})
vi.mock('@/player/queue', () => ({ currentItem: () => null }))
vi.mock('@/lib/glass27/renderer', () => ({
  GlassRenderer: class {
    constructor(readonly canvas: HTMLCanvasElement) {
      if (!gl.works) throw new Error('no WebGL2')
    }
    resize(): void {}
    setWall(): void {}
    draw(): void {}
    dispose(): void {
      gl.disposed++
    }
  }
}))

import { ClearBackdrop } from '@/components/ClearBackdrop'
import { useTheme } from '@/hooks/useTheme'
import { useSettings } from '@/store/settings'

const root = document.documentElement
const initial = useSettings.getState()

describe('Glass27', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class { observe(): void {} unobserve(): void {} disconnect(): void {} })
    useSettings.setState({ ...initial, theme: 'glass27' })
    gl.works = true
    gl.disposed = 0
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    useSettings.setState(initial)
  })

  it('is Clear Glass with a mark of its own, and leaves none behind', () => {
    const { rerender } = renderHook(() => useTheme())
    expect(root.getAttribute('data-theme')).toBe('clear')
    expect(root.hasAttribute('data-g27')).toBe(true)
    useSettings.setState({ theme: 'clear' })
    rerender()
    expect(root.getAttribute('data-theme')).toBe('clear')
    expect(root.hasAttribute('data-g27')).toBe(false)
  })

  it('draws the glass, says so to the style sheet and cleans up after itself', () => {
    const { unmount } = render(<ClearBackdrop />)
    expect(screen.getByTestId('glass27')).toBeInTheDocument()
    expect(root.getAttribute('data-glass27')).toBe('drawn')
    unmount()
    expect(root.hasAttribute('data-glass27')).toBe(false)
    expect(gl.disposed).toBe(1)
  })

  it('without WebGL2 falls back to the glass of the style sheet', () => {
    gl.works = false
    const { container } = render(<ClearBackdrop />)
    expect(screen.queryByTestId('glass27')).toBeNull()
    expect(container.querySelector('.cg-scrim')).not.toBeNull()
    expect(root.hasAttribute('data-glass27')).toBe(false)
  })

  it('with transparency reduced draws nothing', () => {
    useSettings.setState((s) => ({ clear: { ...s.clear, reduceTransparency: true } }))
    render(<ClearBackdrop />)
    expect(screen.queryByTestId('glass27')).toBeNull()
  })
})
