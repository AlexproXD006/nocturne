import type { ReactNode } from 'react'
import { Pause, Play } from 'lucide-react'
import type { Playlist, Track } from '../api/types'
import { playback, useConnect, usePlayer, useSession } from '../services'
import { useField } from '../hooks/useField'
import { useNowPlaying, useNowTrack, useRemoteName } from '../hooks/useNowPlaying'
import { peekNext, upcoming } from '../player/queue'
import { artistNames, greeting } from '../lib/format'
import { useUi } from '../store/ui'
import { useT } from '../i18n'
import { Artwork } from './common'
import { AccountButton } from './Shell'
import { playCollection } from './cards'

/** What comes after the current song in this device's queue. */
function useAfter(): { title: string; more: number } | null {
  const remote = useConnect((s) => s.remote !== null)
  const title = usePlayer((s) => peekNext(s.queue)?.track.title ?? null)
  const count = usePlayer((s) => upcoming(s.queue).length)
  return remote || title === null ? null : { title, more: count - 1 }
}

/** Longer titles are set smaller, so they stay within two lines. */
const sizeOf = (title: string): string => (title.length > 34 ? 'hero-s' : title.length > 18 ? 'hero-m' : 'hero-l')

/**
 * The song that is playing or was left halfway, across the page in the colour of its cover. With nothing to go on
 * with, the last song heard; and for somebody who has just arrived, the first mix.
 */
export function HomeHero({ last, mix }: { last?: Track[]; mix?: Playlist }): ReactNode {
  const tr = useT()
  const name = useSession((s) => s.session?.user.displayName || s.session?.user.username)
  const now = useNowTrack()
  const playing = useNowPlaying()
  const device = useRemoteName()
  const after = useAfter()
  const setFullscreen = useUi((s) => s.setFullscreen)
  const song = now ?? last?.[0]
  const images = song?.artwork ?? mix?.artwork
  const field = useField(images)
  const hello = `${greeting(new Date().getHours())}${name ? `, ${name}` : ''}`
  const title = song?.title ?? mix?.name
  if (!title) {
    return (
      <header className="flex min-h-12 items-center justify-between">
        <h1 className="title-page">{hello}</h1>
        <AccountButton className="md:hidden" />
      </header>
    )
  }

  const said = !now ? (song ? tr('hero.last') : tr('hero.mix')) : device ? tr('hero.onDevice', { name: device }) : playing ? tr('hero.playing') : tr('hero.resume')
  const press = (): void => {
    if (now) playback.toggle()
    else if (last?.length) void playback.playTracks(last, 0, { type: 'home', id: 'recently-played', name: tr('home.s.recentlyPlayed') })
    else if (mix) void playCollection({ kind: 'playlist', item: mix })
  }
  return (
    <header className="hero field" style={field}>
      <Artwork images={images} size={640} alt="" className="hero-cover" rounded="" />
      <span aria-hidden className="hero-veil" />
      <div className="hero-top">
        <h1 className="min-w-0 truncate text-[17px] md:text-fg-muted">
          {hello}
          <span className="max-md:hidden">. {said}</span>
        </h1>
        <AccountButton className="md:hidden" />
      </div>
      <div className="hero-names">
        <p className="mb-1.5 text-[15px] text-fg-muted md:hidden">{said}</p>
        {now ? (
          <button type="button" onClick={() => setFullscreen(true)} className={`hero-title ${sizeOf(title)} text-left hover:underline hover:decoration-2 hover:underline-offset-8`}>
            {title}
          </button>
        ) : (
          <p className={`hero-title ${sizeOf(title)}`}>{title}</p>
        )}
        <p className="mt-2 truncate text-base md:mt-3 md:text-lg">{song ? artistNames(song.artists) : mix?.description}</p>
      </div>
      <div className="hero-act">
        <button type="button" aria-label={now && playing ? tr('ctl.pause') : tr('card.play', { title })} onClick={press} className="play-dot h-15 w-15">
          {now && playing ? <Pause className="h-7 w-7" fill="currentColor" /> : <Play className="is-play h-7 w-7" fill="currentColor" />}
        </button>
        {now && after && (
          <p className="min-w-0 text-[15px] max-md:hidden">
            <span className="block truncate font-semibold">{tr('hero.next', { title: after.title })}</span>
            {after.more > 0 && <span className="block truncate text-sm text-fg-muted">{tr('hero.more', { count: after.more })}</span>}
          </p>
        )}
      </div>
    </header>
  )
}
