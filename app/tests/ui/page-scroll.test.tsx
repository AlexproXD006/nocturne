import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render } from '@testing-library/react'
import { Page } from '@/pages/Page'
import { useNav } from '@/store/nav'
import { scrollMemory } from '@/lib/scrollMemory'

vi.mock('@/services', () => ({ playback: {} }))
vi.mock('@/components/Shell', () => ({ TopBar: () => null }))

let height = 0
let grow: () => void = () => undefined

beforeEach(() => {
  useNav.getState().reset()
  scrollMemory.clear()
  height = 5000
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        grow = cb
      }
      observe(): void {}
      disconnect(): void {
        grow = () => undefined
      }
    }
  )
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height)
})
afterEach(() => vi.unstubAllGlobals())

/** As in the app: one Page per history position. */
function App(): React.ReactNode {
  const index = useNav((s) => s.index)
  return <Page key={index}>content</Page>
}
const scroller = (c: HTMLElement): HTMLElement => c.firstElementChild as HTMLElement
function scrollTo(c: HTMLElement, top: number): void {
  scroller(c).scrollTop = top
  fireEvent.scroll(scroller(c))
}

function leaveAndReturn(c: HTMLElement, meanwhile?: () => void): void {
  scrollTo(c, 900)
  act(() => useNav.getState().go({ name: 'album', id: '1' }))
  expect(scroller(c).scrollTop).toBe(0)
  meanwhile?.()
  act(() => useNav.getState().back())
}

describe('Page scroll memory', () => {
  it('going back returns to the same place', () => {
    const { container } = render(<App />)
    leaveAndReturn(container)
    expect(scroller(container).scrollTop).toBe(900)
  })

  it('waits for the content to be tall enough', () => {
    const { container } = render(<App />)
    leaveAndReturn(container, () => (height = 100))
    expect(scroller(container).scrollTop).toBe(0)
    height = 5000
    act(() => grow())
    expect(scroller(container).scrollTop).toBe(900)
  })

  it('does not move a user who has already acted, nor after 5 s', () => {
    vi.useFakeTimers()
    const { container } = render(<App />)
    leaveAndReturn(container, () => (height = 100))
    fireEvent.wheel(window)
    height = 5000
    act(() => grow())
    expect(scroller(container).scrollTop).toBe(0)

    act(() => useNav.getState().forward())
    scrollMemory.set(useNav.getState().ids[0]!, 900)
    height = 100
    act(() => useNav.getState().back())
    act(() => void vi.advanceTimersByTime(5000))
    height = 5000
    act(() => grow())
    expect(scroller(container).scrollTop).toBe(0)
    vi.useRealTimers()
  })

  it('going to the same page anew starts at the top', () => {
    const { container } = render(<App />)
    scrollTo(container, 900)
    act(() => useNav.getState().go({ name: 'album', id: '1' }))
    act(() => useNav.getState().go({ name: 'home' }))
    expect(scroller(container).scrollTop).toBe(0)
  })

  it('a replaced view starts at the top', () => {
    const { container } = render(<App />)
    scrollTo(container, 900)
    act(() => useNav.getState().replace({ name: 'library', tab: 'albums' }))
    expect(scroller(container).scrollTop).toBe(0)
  })
})
