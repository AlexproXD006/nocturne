import { useRef, type PointerEvent, type RefObject } from 'react'

const SIDE_PX = 64
const DOWN_PX = 110

/**
 * Gestures of a finger on the cover: down closes (the screen follows the finger), left and right change song.
 * Spread the result on the cover, whose `touch-action` has to be `none`.
 */
export function useCoverGestures(screen: RefObject<HTMLElement | null>, does: { close: () => void; next: () => void; previous: () => void }): {
  onPointerDown(e: PointerEvent<HTMLElement>): void
  onPointerMove(e: PointerEvent<HTMLElement>): void
  onPointerUp(): void
  onPointerCancel(): void
} {
  const st = useRef<{ el: HTMLElement; x: number; y: number; dx: number; dy: number; way: 'side' | 'down' | null } | null>(null)
  const follow = (el: HTMLElement | null, value: string, settle: boolean): void => {
    if (!el) return
    el.style.transition = settle ? 'translate 240ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none'
    el.style.translate = value
  }
  const end = (cancelled: boolean): void => {
    const s = st.current
    st.current = null
    if (!s?.way) return
    const cover = s.el.querySelector<HTMLElement>('img')
    if (s.way === 'down') {
      if (!cancelled && s.dy > DOWN_PX) return does.close()
      return follow(screen.current, '0 0', true)
    }
    follow(cover, '0 0', true)
    if (cancelled || Math.abs(s.dx) < SIDE_PX) return
    if (s.dx < 0) does.next()
    else does.previous()
  }
  return {
    onPointerDown(e) {
      if (e.pointerType === 'mouse' || (e.target as HTMLElement).closest('button, select, input')) return
      st.current = { el: e.currentTarget, x: e.clientX, y: e.clientY, dx: 0, dy: 0, way: null }
      e.currentTarget.setPointerCapture?.(e.pointerId)
    },
    onPointerMove(e) {
      const s = st.current
      if (!s) return
      s.dx = e.clientX - s.x
      s.dy = e.clientY - s.y
      if (!s.way) {
        if (Math.hypot(s.dx, s.dy) < 10) return
        s.way = Math.abs(s.dx) > Math.abs(s.dy) ? 'side' : 'down'
      }
      if (s.way === 'down') follow(screen.current, `0 ${Math.max(0, s.dy)}px`, false)
      else follow(s.el.querySelector<HTMLElement>('img'), `${s.dx * 0.6}px 0`, false)
    },
    onPointerUp: () => end(false),
    onPointerCancel: () => end(true)
  }
}
