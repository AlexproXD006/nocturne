import { useCallback, useEffect, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent } from 'react'

export const IDLE_HIDE_MS = 2500
export const TOUCH_SHOW_MS = 3000

/**
 * Auto-hiding overlay controls. Visible at first, hidden after `idleMs` without interaction; mouse movement over
 * the area, a touch, or keyboard focus show them again. They stay visible while `hold` is true (a menu / dialog
 * opened from them), while hovered, and while focus is inside the area. A touch that merely reveals hidden
 * controls does not trigger the click underneath (e.g. seeking on a lyric line).
 */
export function useAutoHide({ hold = false, idleMs = IDLE_HIDE_MS, touchMs = TOUCH_SHOW_MS }: { hold?: boolean; idleMs?: number; touchMs?: number } = {}) {
  const [visible, setVisible] = useState(true)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heldRef = useRef(false)
  const visibleRef = useRef(true)
  const swallow = useRef(false)
  const held = hold || hovered || focused
  heldRef.current = held
  visibleRef.current = visible

  const clear = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  const arm = useCallback((ms: number) => {
    clear()
    setVisible(true)
    if (!heldRef.current) timer.current = setTimeout(() => setVisible(false), ms)
  }, [])

  useEffect(() => {
    if (held) {
      clear()
      setVisible(true)
    } else arm(idleMs)
    return clear
  }, [held, idleMs, arm])

  return {
    visible,
    /** Shows the controls now and re-arms the idle timer. */
    poke: (ms: number = idleMs) => arm(ms),
    rootProps: {
      onMouseMove: () => arm(idleMs),
      onPointerDownCapture: (e: PointerEvent) => {
        if (e.pointerType === 'touch') {
          swallow.current = !visibleRef.current
          arm(touchMs)
        } else arm(idleMs)
      },
      onClickCapture: (e: MouseEvent) => {
        if (swallow.current) {
          swallow.current = false
          e.stopPropagation()
          e.preventDefault()
        }
      },
      onFocusCapture: (e: FocusEvent) => {
        if (e.target !== e.currentTarget) setFocused(true)
      },
      onBlurCapture: () => setFocused(false)
    },
    controlProps: {
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false)
    }
  }
}
