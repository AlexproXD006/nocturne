import type { ReactNode } from 'react'
import { ArrowDownUp } from 'lucide-react'
import { cx } from './common'

/** The pill that sorts a list: filled with the accent while the order is not the usual one. */
export function SortSelect<T extends string>({
  value,
  options,
  usual,
  label,
  onChange,
  className = 'h-11 md:h-10',
  compact = false
}: {
  value: T
  options: readonly { value: T; label: string }[]
  usual: T
  label: string
  onChange: (value: T) => void
  /** Height. */
  className?: string
  /** Only its icon on a phone, among other buttons. */
  compact?: boolean
}): ReactNode {
  return (
    <label className={cx('relative inline-flex min-w-0 items-center rounded-full text-sm font-semibold transition', className, compact && 'shrink-0 max-sm:w-11 max-sm:focus-within:ring-2 max-sm:focus-within:ring-accent', value === usual ? 'bg-white/[0.11] text-fg hover:bg-white/[0.18]' : 'bg-accent text-ink-950')}>
      <ArrowDownUp className={cx('pointer-events-none absolute left-3.5 h-4 w-4', compact && 'max-sm:left-1/2 max-sm:-translate-x-1/2')} aria-hidden />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className={cx(
          'h-full min-w-0 cursor-pointer appearance-none truncate rounded-full border-0 !bg-transparent pr-4 pl-10 font-semibold !text-inherit outline-none focus-visible:ring-2 focus-visible:ring-accent',
          compact && 'max-sm:absolute max-sm:inset-0 max-sm:w-full max-sm:opacity-0'
        )}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} className="bg-ink-850 text-fg">
            {o.label}
          </option>
        ))}
      </select>
    </label>
  )
}
