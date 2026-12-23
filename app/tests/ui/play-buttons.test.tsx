import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { PlayButtons } from '@/pages/Page'
import { tracks } from '../helpers/fixtures'

const h = vi.hoisted(() => ({ play: vi.fn(async () => undefined) }))
vi.mock('@/services', () => ({ playback: { playTracks: h.play } }))
vi.mock('@/components/Shell', () => ({ TopBar: () => null }))

const all = tracks(5)
const ctx = { type: 'library', id: 'all' } as const
const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name })

beforeEach(() => h.play.mockClear())

describe('PlayButtons over a paged list', () => {
  it('waits for the whole list, showing it and ignoring more presses', async () => {
    let done: (v: typeof all) => void = () => undefined
    const loadTracks = vi.fn(() => new Promise<typeof all>((resolve) => (done = resolve)))
    render(<PlayButtons tracks={all.slice(0, 2)} context={ctx} loadTracks={loadTracks} />)
    fireEvent.click(button('Play'))
    expect(button('Play').getAttribute('aria-busy')).toBe('true')
    fireEvent.click(button('Play'))
    fireEvent.click(button('Shuffle play'))
    expect(loadTracks).toHaveBeenCalledTimes(1)
    await act(async () => done(all))
    expect(h.play).toHaveBeenCalledWith(all, 0, ctx, { shuffle: false })
    expect(button('Play').disabled).toBe(false)
  })

  it('shuffle picks its first song among all of them', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    render(<PlayButtons tracks={all.slice(0, 2)} context={ctx} loadTracks={async () => all} />)
    await act(async () => void fireEvent.click(button('Shuffle play')))
    expect(h.play).toHaveBeenCalledWith(all, 4, ctx, { shuffle: true })
  })

  it('a failed load plays nothing and lets you try again', async () => {
    render(<PlayButtons tracks={all.slice(0, 2)} context={ctx} loadTracks={() => Promise.reject(new Error('offline'))} />)
    await act(async () => void fireEvent.click(button('Play')))
    expect(h.play).not.toHaveBeenCalled()
    expect(button('Play').disabled).toBe(false)
  })
})
