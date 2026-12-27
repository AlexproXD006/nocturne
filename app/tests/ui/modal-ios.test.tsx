import { afterEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Modal } from '@/components/Modal'

const dialog = (
  <Modal title="Add" onClose={() => undefined}>
    <input data-autofocus aria-label="Find" />
  </Modal>
)
afterEach(() => {
  vi.restoreAllMocks()
})

it('goes straight to its field where there is a real keyboard', () => {
  render(dialog)
  expect(document.activeElement).toBe(screen.getByLabelText('Find'))
})

it('does not bring up the keyboard of an iPhone by itself', () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15')
  render(dialog)
  expect(document.activeElement).toBe(screen.getByRole('dialog'))
})
