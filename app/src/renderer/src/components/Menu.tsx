import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLiveGlass } from '../hooks/useLiveGlass'
import { useOverlay } from '../hooks/useOverlay'

export interface MenuItem {
  label: string
  icon?: ReactNode
  onSelect: () => void
  disabled?: boolean
}

/** Lightweight anchored menu (context menu / "more" button). Keyboard accessible. `above`: opens upwards from `y` (a button at the bottom of the screen). */
export function Menu({ x, y, items, onClose, above = false }: { x: number; y: number; items: MenuItem[]; onClose: () => void; above?: boolean }): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  useOverlay(onClose)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // As laid out: the opening animation starts smaller.
    const { offsetWidth: width, offsetHeight: height } = el
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(above ? y - height : y, window.innerHeight - height - 8))
    })
    el.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
  }, [x, y, above])

  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? [])
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next = e.key === 'ArrowDown' ? (i + 1) % buttons.length : (i - 1 + buttons.length) % buttons.length
        buttons[next]?.focus()
      }
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  useLiveGlass(ref)
  return createPortal(
    <div
      ref={ref}
      role="menu"
      onClick={(e) => e.stopPropagation()} // React takes it to whoever opened the menu: a song would play
      style={{ left: pos.left, top: pos.top }}
      className="fade-up g-pop g-menu hide-scrollbar fixed z-[100] max-h-[calc(100dvh-16px)] w-max max-w-[min(20rem,calc(100vw-16px))] min-w-52 overflow-y-auto rounded-xl border border-line bg-ink-800/95 p-1.5 shadow-2xl shadow-black/60 backdrop-blur-xl"
    >
      {items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          disabled={it.disabled}
          onClick={() => {
            onClose()
            it.onSelect()
          }}
          className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-fg/90 hover:bg-white/8 focus:bg-white/8 focus:outline-none disabled:opacity-40"
        >
          <span className="text-fg-muted [&>svg]:h-4 [&>svg]:w-4">{it.icon}</span>
          {it.label}
        </button>
      ))}
    </div>,
    document.body
  )
}

export function useMenu(): {
  menu: { x: number; y: number } | null
  open: (x: number, y: number) => void
  close: () => void
} {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const open = useCallback((x: number, y: number) => setMenu({ x, y }), [])
  const close = useCallback(() => setMenu(null), [])
  return { menu, open, close }
}
