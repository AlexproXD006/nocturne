import { type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { useT } from '../i18n'
import { THEMES, type ThemeId } from '../store/settings'
import { cx } from '../components/common'
import { ThemeMock } from './ClearGlassSettings'

// Preview-only swatch colours (background = ink-950, bars = fg) per theme,
// mirroring the override blocks in styles.css. The accent dot uses the live
// accent, so it is not duplicated here.
const THEME_PREVIEW: Record<Exclude<ThemeId, 'glass' | 'glass27' | 'clear'>, { bg: string; fg: string }> = {
  nocturne: { bg: 'linear-gradient(#0a0f1d 0 62%, #123049 62%)', fg: '#eef1fa' },
  dark: { bg: '#08080b', fg: '#f3f3f6' },
  adaptive: {
    bg: 'radial-gradient(120% 90% at 20% 10%, #ff7a5c 0%, transparent 55%), radial-gradient(100% 80% at 100% 100%, #7b5cff 0%, transparent 60%), #07070a',
    fg: '#f3f3f6'
  },
  oled: { bg: '#000000', fg: '#f3f3f6' },
  dim: { bg: '#15202b', fg: '#f0f3f5' },
  midnight: { bg: '#0a0e1a', fg: '#eef1f8' },
  dracula: { bg: '#282a36', fg: '#f8f8f2' },
  nord: { bg: '#2e3440', fg: '#eceff4' },
  tokyonight: { bg: '#1a1b26', fg: '#c0caf5' },
  catppuccin: { bg: '#1e1e2e', fg: '#cdd6f4' },
  rosepine: { bg: '#191724', fg: '#e0def4' },
  gruvbox: { bg: '#1d2021', fg: '#ebdbb2' }
}

function ThemeCardShell({ selected, label, onClick, children }: { selected: boolean; label: string; onClick: () => void; children: ReactNode }): ReactNode {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cx('group flex flex-col items-center gap-1.5 rounded-xl p-1.5 transition-colors', selected ? 'bg-white/[0.06]' : 'hover:bg-white/[0.04]')}
    >
      {children}
      <span className={cx('text-center text-[12px] leading-tight font-medium', selected ? 'text-fg' : 'text-fg-muted')}>{label}</span>
    </button>
  )
}

export function ThemePicker({
  value,
  clearScheme,
  accentRgb,
  onChange,
  onPickClear
}: {
  value: ThemeId
  clearScheme: 'light' | 'dark'
  accentRgb: string
  onChange: (id: ThemeId) => void
  onPickClear: (scheme: 'light' | 'dark') => void
}): ReactNode {
  const tr = useT()
  return (
    <div role="radiogroup" aria-label={tr('set.theme')} className="grid grid-cols-[repeat(auto-fill,minmax(5rem,1fr))] gap-3 sm:w-[22rem]">
      {THEMES.map((t) => {
        if (t.id === 'glass' || t.id === 'glass27') {
          return (
            <ThemeCardShell key={t.id} selected={value === t.id} label={tr(t.labelKey)} onClick={() => onChange(t.id)}>
              <ThemeMock variant={t.id === 'glass' ? 'midnight' : 'glass27'} selected={value === t.id} />
            </ThemeCardShell>
          )
        }
        if (t.id === 'clear') {
          // Two cards (light / dark) for one theme; "System" lives in the Clear Glass options below.
          return (['light', 'dark'] as const).map((scheme) => {
            const selected = value === 'clear' && clearScheme === scheme
            return (
              <ThemeCardShell key={`clear-${scheme}`} selected={selected} label={tr(scheme === 'light' ? 'theme.clearLight' : 'theme.clearDark')} onClick={() => onPickClear(scheme)}>
                <ThemeMock variant={scheme === 'light' ? 'clear-light' : 'clear-dark'} selected={selected} />
              </ThemeCardShell>
            )
          })
        }
        const preview = THEME_PREVIEW[t.id]
        const selected = value === t.id
        return (
          <ThemeCardShell key={t.id} selected={selected} label={tr(t.labelKey)} onClick={() => onChange(t.id)}>
            <span
              aria-hidden
              className={cx(
                'relative flex h-[4.25rem] w-full flex-col justify-end gap-1 overflow-hidden rounded-lg p-2 ring-1 ring-inset ring-white/10 transition-shadow',
                selected && 'ring-2 ring-accent'
              )}
              style={{ background: preview.bg }}
            >
              <span className="h-1.5 w-8 rounded-full" style={{ background: preview.fg }} />
              <span className="flex items-center gap-1">
                <span className="h-1.5 w-5 rounded-full opacity-60" style={{ background: preview.fg }} />
                <span className="h-2.5 w-2.5 rounded-full" style={{ background: `rgb(${accentRgb})` }} />
              </span>
              {selected && (
                <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-ink-950">
                  <Check className="h-3 w-3" strokeWidth={3} />
                </span>
              )}
            </span>
          </ThemeCardShell>
        )
      })}
    </div>
  )
}

