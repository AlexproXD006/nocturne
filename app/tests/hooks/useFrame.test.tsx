import { afterEach, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'

vi.mock('@/services', () => ({ getEngine: () => null, getNativeClock: () => null, useConnect: {}, usePlayer: {} }))
import { useFrame } from '@/hooks/useClock'

afterEach(() => vi.restoreAllMocks())

it('never reports negative time, even when the first frame began before the page got busy', () => {
  const frames: FrameRequestCallback[] = []
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((f) => frames.push(f))
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  const seen: number[] = []
  function Probe(): null {
    useFrame((dt) => void seen.push(dt))
    return null
  }
  render(<Probe />)
  frames.shift()!(700)
  frames.shift()!(716)
  frames.shift()!(9000)
  expect(seen).toEqual([0, 0.016, 0.1])
})
