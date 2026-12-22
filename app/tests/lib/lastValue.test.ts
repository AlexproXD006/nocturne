import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLastValueSaver } from '@/lib/lastValue'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('saves once, with the last value, when the burst ends', () => {
  const save = vi.fn()
  const s = createLastValueSaver<number>(save, 300)
  for (let i = 0; i < 20; i++) {
    s.push(i)
    vi.advanceTimersByTime(50)
  }
  expect(save).not.toHaveBeenCalled()
  vi.advanceTimersByTime(300)
  expect(save.mock.calls).toEqual([[19]])
})

it('flush saves what is pending, and only once', () => {
  const save = vi.fn()
  const s = createLastValueSaver<number>(save, 300)
  s.flush()
  s.push(1)
  s.flush()
  vi.advanceTimersByTime(1000)
  expect(save.mock.calls).toEqual([[1]])
})
