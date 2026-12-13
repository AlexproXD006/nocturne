import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useAutoHide } from '@/hooks/useAutoHide'

function Probe({ hold = false, onClick }: { hold?: boolean; onClick?: () => void }) {
  const a = useAutoHide({ hold })
  return (
    <div data-testid="root" data-visible={a.visible} {...a.rootProps}>
      <button data-testid="ctl" {...a.controlProps}>
        c
      </button>
      <p data-testid="line" onClick={onClick}>
        line
      </p>
    </div>
  )
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
const vis = (): string | null => screen.getByTestId('root').getAttribute('data-visible')
const wait = (ms: number): void => void act(() => void vi.advanceTimersByTime(ms))

describe('useAutoHide', () => {
  it('is visible, hides after 2.5 s idle and returns on mouse move, then hides again', () => {
    render(<Probe />)
    expect(vis()).toBe('true')
    wait(2400)
    expect(vis()).toBe('true')
    wait(200)
    expect(vis()).toBe('false')
    fireEvent.mouseMove(screen.getByTestId('root'))
    expect(vis()).toBe('true')
    wait(2600)
    expect(vis()).toBe('false')
  })

  it('stays visible while hovered, while focused, and while held (dialog open)', () => {
    const { rerender } = render(<Probe />)
    fireEvent.mouseEnter(screen.getByTestId('ctl'))
    wait(10_000)
    expect(vis()).toBe('true')
    fireEvent.mouseLeave(screen.getByTestId('ctl'))
    wait(2600)
    expect(vis()).toBe('false')
    act(() => screen.getByTestId('ctl').focus())
    expect(vis()).toBe('true')
    wait(10_000)
    expect(vis()).toBe('true')
    act(() => screen.getByTestId('ctl').blur())
    wait(2600)
    expect(vis()).toBe('false')
    rerender(<Probe hold />)
    expect(vis()).toBe('true')
    wait(10_000)
    expect(vis()).toBe('true')
    rerender(<Probe hold={false} />)
    wait(2600)
    expect(vis()).toBe('false')
  })

  it('a touch shows hidden controls for ~3 s without triggering the tap underneath', () => {
    const onClick = vi.fn()
    render(<Probe onClick={onClick} />)
    wait(3000)
    expect(vis()).toBe('false')
    const line = screen.getByTestId('line')
    fireEvent.pointerDown(line, { pointerType: 'touch' })
    fireEvent.click(line)
    expect(vis()).toBe('true')
    expect(onClick).not.toHaveBeenCalled()
    wait(2900)
    expect(vis()).toBe('true')
    wait(200)
    expect(vis()).toBe('false')
    // when the controls were already visible a tap acts normally
    fireEvent.mouseMove(screen.getByTestId('root'))
    fireEvent.pointerDown(line, { pointerType: 'touch' })
    fireEvent.click(line)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
