import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ adminSound: vi.fn(), caps: {} as Record<string, boolean> }))

vi.mock('@/services', async () => {
  const { create } = await import('zustand')
  return { useSession: create(() => ({ server: { capabilities: h.caps } })), api: h }
})

import { SoundCard } from '@/pages/admin/SoundCard'
import { resources } from '@/lib/resource'

const status = (over = {}) => ({ enabled: true, tracks: 2000, heard: 480, failed: 0, pending: 1520, running: true, ...over })

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  resources.clear()
  h.caps.sound = true
})
afterEach(() => {
  vi.useRealTimers()
})

describe('admin: how the library sounds', () => {
  it('follows the analysis until it is done', async () => {
    h.adminSound.mockResolvedValueOnce(status()).mockResolvedValue(status({ heard: 1999, failed: 1, pending: 0 }))
    render(<SoundCard />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '24')
    expect(screen.getByText('480 of 2,000 songs listened to.')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(screen.getByText('1,999 songs listened to. 1 could not be listened to.')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(h.adminSound).toHaveBeenCalledTimes(2)
  })

  it('is not there when the server does not listen', async () => {
    h.adminSound.mockResolvedValue(status({ enabled: false }))
    const { container, unmount } = render(<SoundCard />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(container).toBeEmptyDOMElement()
    unmount()
    vi.clearAllMocks()
    h.caps.sound = false
    render(<SoundCard />)
    expect(h.adminSound).not.toHaveBeenCalled()
  })
})
