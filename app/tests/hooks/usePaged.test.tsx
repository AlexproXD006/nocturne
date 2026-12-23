import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { usePaged } from '@/hooks/usePaged'
import { resources } from '@/lib/resource'
import { useUi } from '@/store/ui'
import type { Page } from '@/api/types'

const h = vi.hoisted(() => ({ bulk: false }))
vi.mock('@/services', () => ({ useSession: { getState: () => ({ server: { capabilities: { libraryBulk: h.bulk } } }) } }))

let data: number[] = []
const fetcher = vi.fn(async (offset: number, limit: number): Promise<Page<number>> => ({
  items: data.slice(offset, offset + limit),
  offset,
  limit,
  total: data.length
}))
const numbers = (n: number): number[] => Array.from({ length: n }, (_, i) => i)
const use = (key = 'library:test') => renderHook(() => usePaged<number>(key, fetcher, 100))
const asked = (): number[][] => fetcher.mock.calls.map(([offset, limit]) => [offset, limit])

beforeEach(() => {
  resources.clear()
  fetcher.mockClear()
  h.bulk = false
  data = numbers(450)
  useUi.setState({ toasts: [] })
})
afterEach(() => vi.useRealTimers())

describe('usePaged memory', () => {
  it('comes back with everything at once, without asking again', async () => {
    const first = use()
    await waitFor(() => expect(first.result.current.items).toHaveLength(100))
    first.unmount()
    const again = use()
    expect(again.result.current.items).toHaveLength(100)
    expect(again.result.current.loading).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('after a minute checks behind the list and replaces it only if it changed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = use()
    await waitFor(() => expect(first.result.current.items).toHaveLength(100))
    first.unmount()

    vi.setSystemTime(Date.now() + 61_000)
    const same = use()
    const shown = same.result.current.items
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    await act(async () => undefined)
    expect(same.result.current.items).toBe(shown)
    same.unmount()

    data = [999, ...data]
    vi.setSystemTime(Date.now() + 61_000)
    const changed = use()
    expect(changed.result.current.items[0]).toBe(0)
    await waitFor(() => expect(changed.result.current.items[0]).toBe(999))
    expect(changed.result.current.items).toHaveLength(100)
    expect(asked()).toEqual([[0, 100], [0, 100], [0, 100]])
  })

  it('forgets on invalidate and clear, also with the page closed', async () => {
    for (const forget of [() => resources.invalidate('library:'), () => resources.clear()]) {
      const first = use()
      await waitFor(() => expect(first.result.current.items).toHaveLength(100))
      first.unmount()
      forget()
      const again = use()
      expect(again.result.current.items).toEqual([])
      await waitFor(() => expect(again.result.current.items).toHaveLength(100))
      again.unmount()
      resources.clear()
    }
  })

  it('reloads an open list that is invalidated', async () => {
    const view = use()
    await waitFor(() => expect(view.result.current.items).toHaveLength(100))
    data = [7]
    act(() => resources.invalidate('library:test'))
    await waitFor(() => expect(view.result.current.items).toEqual([7]))
  })
})

describe('usePaged loadAll', () => {
  const loaded = async () => {
    const view = use()
    await waitFor(() => expect(view.result.current.items).toHaveLength(100))
    return view
  }

  it('asks for the rest 200 at a time; two calls share the download', async () => {
    const view = await loaded()
    let a: Promise<number[]>, b: Promise<number[]>
    act(() => {
      a = view.result.current.loadAll()
      b = view.result.current.loadAll()
    })
    expect(a!).toBe(b!)
    await act(async () => expect(await a!).toEqual(data))
    expect(view.result.current.done).toBe(true)
    expect(asked()).toEqual([[0, 100], [100, 200], [300, 200]])
  })

  it('asks for the rest at once from a server with libraryBulk', async () => {
    h.bulk = true
    const view = await loaded()
    await act(async () => expect(await view.result.current.loadAll()).toHaveLength(450))
    expect(asked()).toEqual([[0, 100], [100, 5000]])
  })

  it('a failure half way is reported and keeps what was loaded', async () => {
    const view = await loaded()
    fetcher.mockImplementationOnce(async (offset, limit) => ({ items: data.slice(offset, offset + limit), offset, limit, total: data.length }))
    fetcher.mockRejectedValueOnce(new Error('offline'))
    await act(async () => expect(view.result.current.loadAll()).rejects.toThrow('offline'))
    expect(view.result.current.items).toHaveLength(300)
    expect(useUi.getState().toasts).toHaveLength(1)
    await act(async () => expect(await view.result.current.loadAll()).toHaveLength(450))
  })
})
