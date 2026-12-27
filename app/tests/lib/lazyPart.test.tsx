import { act, cleanup, render, screen } from '@testing-library/react'
import { Component, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lazyPart } from '../../src/renderer/src/lib/lazyPart'

const Hello = ({ name }: { name: string }): ReactNode => <p>hello {name}</p>

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    return this.state.failed ? <p>failed</p> : this.props.children
  }
}

describe('lazyPart', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shows the placeholder, then the part, and loads it only once', async () => {
    const load = vi.fn(async () => Hello)
    const Part = lazyPart(load, <p>wait</p>)
    const first = render(<Part name="a" />)
    expect(screen.getByText('wait')).toBeTruthy()
    await act(async () => vi.runAllTimersAsync())
    expect(screen.getByText('hello a')).toBeTruthy()
    first.unmount()
    render(<Part name="b" />)
    expect(screen.getByText('hello b')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('renders at once when it was fetched ahead of time', async () => {
    const Part = lazyPart(async () => Hello, <p>wait</p>)
    await Part.preload()
    render(<Part name="c" />)
    expect(screen.getByText('hello c')).toBeTruthy()
  })

  it('tries a failed fetch again, then tells the boundary, and can be opened later', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const load = vi.fn<() => Promise<typeof Hello>>().mockRejectedValueOnce(new Error('net')).mockRejectedValueOnce(new Error('net')).mockResolvedValue(Hello)
    const Part = lazyPart(load)
    const first = render(<Boundary><Part name="d" /></Boundary>)
    await act(async () => vi.runAllTimersAsync())
    expect(screen.getByText('failed')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(2)
    first.unmount()
    render(<Boundary><Part name="d" /></Boundary>)
    await act(async () => vi.runAllTimersAsync())
    expect(screen.getByText('hello d')).toBeTruthy()
  })
})
