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
  className = 'h-10'
}: {
  value: T
  options: readonly { value: T; label: string }[]
  usual: T
  label: string
  onChange: (value: T) => void
  /** Height. */
  className?: string
}): ReactNode {
  return (
    <label className={cx('relative inline-flex min-w-0 items-center rounded-full text-sm font-semibold transition', className, value === usual ? 'bg-white/[0.08] text-fg hover:bg-white/[0.14]' : 'bg-accent text-ink-950')}>
      <ArrowDownUp className="pointer-events-none absolute left-3.5 h-4 w-4" aria-hidden />
      <select
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className="h-full min-w-0 cursor-pointer appearance-none truncate rounded-full border-0 !bg-transparent pr-4 pl-10 font-semibold !text-inherit outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
