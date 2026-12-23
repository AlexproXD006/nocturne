import { describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { useOverlay } from '@/hooks/useOverlay'
import { closeTopOverlay } from '@/lib/overlays'
import { Menu } from '@/components/Menu'
import { Modal } from '@/components/Modal'

function Probe({ onClose, active = true }: { onClose: () => void; active?: boolean }) {
  useOverlay(onClose, active)
  return null
}

describe('useOverlay', () => {
  it('registers while mounted and removes itself on unmount', () => {
    const onClose = vi.fn()
    const { unmount } = render(<Probe onClose={onClose} />)
    expect(closeTopOverlay()).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    expect(closeTopOverlay()).toBe(false)
  })

  it('does not register when inactive, and unregisters when it becomes inactive', () => {
    const onClose = vi.fn()
    const { rerender } = render(<Probe onClose={onClose} active={false} />)
    expect(closeTopOverlay()).toBe(false)
    rerender(<Probe onClose={onClose} active />)
    rerender(<Probe onClose={onClose} active={false} />)
    expect(closeTopOverlay()).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('calls the latest onClose, not the one from the first render', () => {
    const first = vi.fn()
    const latest = vi.fn()
    const { rerender } = render(<Probe onClose={first} />)
    rerender(<Probe onClose={latest} />)
    closeTopOverlay()
    expect(first).not.toHaveBeenCalled()
    expect(latest).toHaveBeenCalledTimes(1)
  })
})

describe('overlays with the Android back button', () => {
  it('a menu open inside a dialog closes first, then the dialog', () => {
    const onDialogClose = vi.fn()
    const items = [{ label: 'Item', onSelect: () => undefined }]
    const dialog = (menu: boolean, onMenuClose = (): void => undefined) => (
      <Modal title="Dialog" onClose={onDialogClose}>
        {menu && <Menu x={0} y={0} items={items} onClose={onMenuClose} />}
      </Modal>
    )
    const onMenuClose = vi.fn(() => rerender(dialog(false)))
    const { rerender } = render(dialog(false))
    rerender(dialog(true, onMenuClose))
    expect(closeTopOverlay()).toBe(true)
    expect(onMenuClose).toHaveBeenCalledTimes(1)
    expect(onDialogClose).not.toHaveBeenCalled()
    expect(closeTopOverlay()).toBe(true)
    expect(onDialogClose).toHaveBeenCalledTimes(1)
  })

  it('a dialog that cannot be dismissed swallows the back button without closing', () => {
    const onClose = vi.fn()
    render(<Modal title="Saving" onClose={onClose} dismissible={false} />)
    expect(closeTopOverlay()).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('returns false once nothing is open', () => {
    const { unmount } = render(<Modal title="Dialog" onClose={() => undefined} />)
    unmount()
    expect(closeTopOverlay()).toBe(false)
  })
})
