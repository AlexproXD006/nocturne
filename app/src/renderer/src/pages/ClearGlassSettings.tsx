import { useId, type CSSProperties, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { useT } from '../i18n'
import { useSettings } from '../store/settings'
import { CLEAR_SCHEMES, WALLPAPERS, type ClearScheme } from '../lib/clearGlass'
import { cx } from '../components/common'
import { Row, Segmented, Toggle } from './SettingsControls'

export type MockVariant = 'midnight' | 'clear-light' | 'clear-dark' | 'glass27'

const MOCK = {
  midnight: {
    bg: 'radial-gradient(90% 90% at 15% 0%, rgb(143 180 255 / 0.55) 0%, transparent 60%), radial-gradient(80% 80% at 100% 100%, rgb(86 70 200 / 0.5) 0%, transparent 60%), #070a12',
    island: 'linear-gradient(180deg, rgb(255 255 255 / 0.1), rgb(255 255 255 / 0.03)), rgb(14 21 40 / 0.55)',
    line: 'rgb(255 255 255 / 0.18)',
    text: '#eef2fa',
    accent: '143 180 255'
  },
  glass27: {
    bg: 'radial-gradient(70% 90% at 85% 10%, #ff9a5c 0%, transparent 60%), radial-gradient(80% 90% at 10% 90%, #1a8fd0 0%, transparent 65%), #4a2f7d',
    island: 'linear-gradient(135deg, rgb(255 255 255 / 0.22), rgb(20 20 24 / 0.2) 30%), rgb(20 20 20 / 0.34)',
    line: 'rgb(255 255 255 / 0.42)',
    text: '#ffffff',
    accent: '96 205 255'
  },
  'clear-dark': {
    bg: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 160 100' preserveAspectRatio='none'%3E%3Crect width='160' height='100' fill='%2309090c'/%3E%3Cpath d='M-5 78C30 70 55 74 80 52S130 16 170 6V42C138 42 118 70 82 87S24 104-5 102Z' fill='%2326262d'/%3E%3Cpath d='M-5 78C30 70 55 74 80 52S130 16 170 6' fill='none' stroke='%23fff' stroke-opacity='.7' stroke-width='.8'/%3E%3C/svg%3E\") center / cover",
    island: 'rgb(40 40 48 / 0.6)',
    line: 'rgb(255 255 255 / 0.14)',
    text: '#f3f3f7',
    accent: '184 163 255'
  },
  'clear-light': {
    bg: "linear-gradient(rgb(240 240 245 / 0.6), rgb(240 240 245 / 0.6)), url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 160 100' preserveAspectRatio='none'%3E%3Crect width='160' height='100' fill='%2309090c'/%3E%3Cpath d='M-5 78C30 70 55 74 80 52S130 16 170 6V42C138 42 118 70 82 87S24 104-5 102Z' fill='%2326262d'/%3E%3Cpath d='M-5 78C30 70 55 74 80 52S130 16 170 6' fill='none' stroke='%23fff' stroke-opacity='.7' stroke-width='.8'/%3E%3C/svg%3E\") center / cover",
    island: 'rgb(255 255 255 / 0.66)',
    line: 'rgb(0 0 0 / 0.12)',
    text: '#16161b',
    accent: '106 73 204'
  }
} satisfies Record<MockVariant, { bg: string; island: string; line: string; text: string; accent: string }>

/** A tiny mock of the app (sidebar + content island + now-playing dock) drawn with inline styles, so it looks right whatever theme is active. */
export function ThemeMock({ variant, selected, className }: { variant: MockVariant; selected?: boolean; className?: string }): ReactNode {
  const m = MOCK[variant]
  const island: CSSProperties = { background: m.island, border: `1px solid ${m.line}`, borderRadius: 4, position: 'absolute' }
  const bar = (w: string, o = 0.5): CSSProperties => ({ height: 2, width: w, borderRadius: 2, background: m.text, opacity: o })
  return (
    <span aria-hidden className={cx('relative block h-[4.25rem] w-full overflow-hidden rounded-[10px] ring-1 ring-inset ring-white/10', selected && 'ring-2 ring-accent', className)} style={{ background: m.bg }}>
      <span style={{ ...island, left: 3, top: 3, bottom: 15, width: '24%' }}>
        <span className="absolute inset-x-1 top-1.5 flex flex-col gap-1">
          <span style={bar('70%', 0.35)} />
          <span style={{ height: 5, borderRadius: 3, background: `rgb(${m.accent} / 0.22)`, boxShadow: `inset 0 0 0 0.5px rgb(${m.accent} / 0.6)` }} />
          <span style={bar('55%', 0.35)} />
        </span>
      </span>
      <span style={{ ...island, left: '28%', right: 3, top: 3, bottom: 15 }}>
        <span className="absolute inset-x-1.5 top-1.5 flex flex-col gap-1">
          <span style={bar('45%', 0.7)} />
          <span style={bar('85%', 0.3)} />
          <span style={{ height: 5, borderRadius: 3, background: `rgb(${m.accent} / 0.2)`, boxShadow: `inset 0 0 0 0.5px rgb(${m.accent} / 0.6)` }} />
          <span style={bar('70%', 0.3)} />
        </span>
      </span>
      <span style={{ ...island, left: '12%', right: '12%', bottom: 3, height: 10, borderRadius: 5 }}>
        <span className="absolute top-1/2 right-2 left-5 h-[2px] -translate-y-1/2 rounded-full" style={{ background: `${m.text}33` }}>
          <span className="absolute inset-y-0 left-0 w-[45%] rounded-full" style={{ background: `rgb(${m.accent})` }} />
        </span>
      </span>
      {selected && (
        <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-ink-950">
          <Check className="h-3 w-3" strokeWidth={3} />
        </span>
      )}
    </span>
  )
}

/** Clear Glass options: light/dark/system, transparency, wallpaper, reduce transparency, accent source. */
export function ClearGlassPanel(): ReactNode {
  const tr = useT()
  const clear = useSettings((s) => s.clear)
  const updateClear = useSettings((s) => s.updateClear)
  const bent = useSettings((s) => s.theme === 'glass27')
  const tId = useId()
  const schemeLabel = (s: ClearScheme): string => tr(`cg.scheme.${s}`)
  return (
    <div className="space-y-5" data-testid="clear-glass-panel">
      <Row label={tr('cg.scheme')} hint={tr('cg.schemeHint')}>
        <Segmented label={tr('cg.scheme')} value={clear.scheme} options={CLEAR_SCHEMES.map((s) => ({ id: s, label: schemeLabel(s) }))} onChange={(v) => updateClear({ scheme: v })} />
      </Row>
      <Row label={tr('cg.transparency')} htmlFor={tId} hint={tr('cg.transparencyHint')}>
        <div className="flex items-center gap-3">
          <input
            id={tId}
            type="range"
            className="range w-44 sm:w-52"
            min={0}
            max={100}
            step={1}
            value={clear.transparency}
            disabled={clear.reduceTransparency}
            aria-valuetext={`${clear.transparency} %`}
            style={{ ['--fill' as string]: `${clear.transparency}%` }}
            onChange={(e) => updateClear({ transparency: Number(e.currentTarget.value) })}
          />
          <span className="min-w-12 shrink-0 text-right text-sm text-fg-muted tabular-nums">{clear.transparency} %</span>
        </div>
      </Row>
      <Row label={tr('cg.reduce')} hint={tr('cg.reduceHint')}>
        <Toggle label={tr('cg.reduce')} checked={clear.reduceTransparency} onChange={(v) => updateClear({ reduceTransparency: v })} />
      </Row>
      <Row label={tr('cg.wallpaper')} hint={tr(bent ? 'cg.wallpaperHint27' : 'cg.wallpaperHint')}>
        <div role="radiogroup" aria-label={tr('cg.wallpaper')} className="grid grid-cols-3 gap-2.5 sm:w-[19rem]">
          {WALLPAPERS.map((w) => {
            const selected = clear.wallpaper === w.id
            return (
              <button
                key={w.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={tr(w.labelKey)}
                title={tr(w.labelKey)}
                onClick={() => updateClear({ wallpaper: w.id })}
                className="group flex flex-col items-center gap-1 rounded-[14px] p-1 text-center"
              >
                <span
                  aria-hidden
                  className={cx('relative block h-11 w-full overflow-hidden rounded-[10px] ring-1 ring-inset ring-white/10', selected && 'ring-2 ring-accent')}
                  style={w.css ? { background: w.css, backgroundSize: 'cover' } : { background: 'linear-gradient(135deg, rgb(var(--accent-rgb) / 0.8), #20202a 70%)' }}
                >
                  {selected && (
                    <span className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-accent text-ink-950">
                      <Check className="h-3 w-3" strokeWidth={3} />
                    </span>
                  )}
                </span>
                <span className={cx('text-[11px] leading-tight font-medium', selected ? 'text-fg' : 'text-fg-muted')}>{tr(w.labelKey)}</span>
              </button>
            )
          })}
        </div>
      </Row>
      <Row label={tr('cg.accentCover')} hint={tr('cg.accentCoverHint')}>
        <Toggle label={tr('cg.accentCover')} checked={clear.accentFromCover} onChange={(v) => updateClear({ accentFromCover: v })} />
      </Row>
      <Row label={tr('cg.beatGlow')}>
        <Toggle label={tr('cg.beatGlow')} checked={clear.beatGlow} onChange={(v) => updateClear({ beatGlow: v })} />
      </Row>
    </div>
  )
}
