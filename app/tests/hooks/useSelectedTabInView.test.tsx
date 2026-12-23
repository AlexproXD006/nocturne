import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Tabs } from '../../src/renderer/src/components/Tabs'

const IDS = ['one', 'two', 'three', 'four'] as const
type Id = (typeof IDS)[number]

/** A row 250 px wide with four tabs of 100. */
function layout(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const at = IDS.findIndex((id) => this.id.endsWith(id))
    if (at < 0) return new DOMRect(0, 0, 250, 40)
    return new DOMRect(at * 100 - this.closest('.overflow-x-auto')!.scrollLeft, 0, 100, 40)
  })
}

const bar = (value: Id): React.ReactElement => <Tabs tabs={IDS.map((id) => ({ id, label: id }))} value={value} onChange={() => {}} label="Tabs" idPrefix="t" />
const scrolled = (): number => screen.getByRole('tablist').parentElement!.scrollLeft

describe('tabs that scroll sideways', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows the selected one, also when the page opens on it', () => {
    layout()
    const { rerender } = render(bar('four'))
    expect(scrolled()).toBe(166)
    rerender(bar('two'))
    expect(scrolled()).toBe(84)
  })

  it('does not move when it is already in view', () => {
    layout()
    const { rerender } = render(bar('one'))
    expect(scrolled()).toBe(0)
    rerender(bar('two'))
    expect(scrolled()).toBe(0)
  })
})
