import type { ReactNode } from 'react'
import { Play } from 'lucide-react'
import type { Playlist } from '../api/types'
import { useField } from '../hooks/useField'
import { useNav } from '../store/nav'
import { useT } from '../i18n'
import { Artwork } from './common'
import { playCollection } from './cards'

/** How lively the first songs of a mix are, one bar each. */
export function EnergyBars({ levels, className }: { levels: number[]; className?: string }): ReactNode {
  return (
    <span aria-hidden className={className ? `energy-bars ${className}` : 'energy-bars'}>
      {levels.slice(0, 10).map((v, i) => (
        <span key={i} style={{ height: `${22 + v * 0.78}%`, animationDelay: `${i * 35}ms` }} />
      ))}
    </span>
  )
}

/** A mix in the colour of its cover, with the shape of what it plays. */
export function MixCard({ mix }: { mix: Playlist }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const field = useField(mix.artwork)
  return (
    <div className="mix-card field group" style={field}>
      <button type="button" onClick={() => go(mix.mix ? { name: 'mix', id: mix.id } : { name: 'playlist', id: mix.id })} className="absolute inset-0 rounded-[inherit] text-left">
        <Artwork images={mix.artwork} size={112} className="mix-cover" rounded="" />
        {mix.levels && <EnergyBars levels={mix.levels} className="mix-bars" />}
        <span className="mix-names">
          <span className="block truncate text-[17px] font-bold tracking-tight md:text-xl">{mix.name}</span>
          <span className="block truncate text-[13px] text-fg-muted">{mix.description || tr('nav.playlist')}</span>
        </span>
      </button>
      <button
        type="button"
        aria-label={tr('card.play', { title: mix.name })}
        onClick={() => void playCollection({ kind: 'playlist', item: mix })}
        className="play-dot mix-play h-11 w-11"
      >
        <Play className="is-play h-5 w-5" fill="currentColor" />
      </button>
    </div>
  )
}
