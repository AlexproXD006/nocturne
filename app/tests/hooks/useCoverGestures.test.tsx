import { useRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useCoverGestures } from '@/hooks/useCoverGestures'

const does = { close: vi.fn(), next: vi.fn(), previous: vi.fn() }
function Player(): React.ReactElement {
  const screenRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={screenRef} data-testid="screen">
      <div data-testid="cover" {...useCoverGestures(screenRef, does)}>
        <img alt="" />
        <button type="button">Video</button>
      </div>
    </div>
  )
}
const drag = (dx: number, dy: number, over: { pointerType?: string; from?: HTMLElement; cancel?: boolean } = {}): void => {
  const cover = screen.getByTestId('cover')
  const at = { pointerId: 1, pointerType: over.pointerType ?? 'touch' }
  fireEvent.pointerDown(over.from ?? cover, { ...at, clientX: 200, clientY: 200 })
  fireEvent.pointerMove(cover, { ...at, clientX: 200 + dx / 2, clientY: 200 + dy / 2 })
  fireEvent.pointerMove(cover, { ...at, clientX: 200 + dx, clientY: 200 + dy })
  if (over.cancel) fireEvent.pointerCancel(cover, at)
  else fireEvent.pointerUp(cover, at)
}

describe('gestures on the cover', () => {
  beforeEach(() => {
    Object.values(does).forEach((f) => f.mockClear())
    render(<Player />)
  })
  const calls = (): number[] => [does.close, does.next, does.previous].map((f) => f.mock.calls.length)

  it('goes to the next song to the left, to the previous one to the right, and closes downwards', () => {
    drag(-120, 10)
    expect(calls()).toEqual([0, 1, 0])
    drag(120, -10)
    expect(calls()).toEqual([0, 1, 1])
    drag(10, 160)
    expect(calls()).toEqual([1, 1, 1])
  })

  it('goes back to its place after a short drag, an upward one or a cancelled one', () => {
    drag(-40, 0)
    drag(0, 60)
    drag(0, -200)
    drag(-200, 0, { cancel: true })
    expect(calls()).toEqual([0, 0, 0])
    expect(screen.getByTestId('screen').style.translate).toMatch(/^0(px)?( 0(px)?)?$/)
  })

  it('leaves the mouse and the buttons alone', () => {
    drag(-200, 0, { pointerType: 'mouse' })
    drag(-200, 0, { from: screen.getByRole('button') })
    expect(calls()).toEqual([0, 0, 0])
  })
})
