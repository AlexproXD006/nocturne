import type { CSSProperties, ReactNode } from 'react'
import { UserRound } from 'lucide-react'
import type { Friend, Image, Person } from '../api/types'
import { rgbString, toField } from '../lib/color'
import { artistNames } from '../lib/format'
import { toneOf } from '../lib/personTone'
import { useNav } from '../store/nav'
import { useT } from '../i18n'
import { Artwork, cx } from './common'
import { Equalizer } from './TrackList'

/** Somebody's photo, or their initial on their own colour; `gone`, nobody in particular. `className` gives the size and the size of the letter. */
export function PersonAvatar({ person, size, className }: { person: { id: string; name: string; avatar?: Image[]; gone?: boolean }; size: number; className: string }): ReactNode {
  if (person.gone) {
    return (
      <span aria-hidden className={cx('flex shrink-0 items-center justify-center rounded-full bg-white/[0.11] text-fg-muted', className)}>
        <UserRound className="h-1/2 w-1/2" />
      </span>
    )
  }
  if (person.avatar?.length) return <Artwork images={person.avatar} size={size} round className={cx('shrink-0', className)} />
  const [ground, ink] = toneOf(person.id)
  return (
    <span aria-hidden className={cx('flex shrink-0 items-center justify-center rounded-full font-bold', className)} style={{ background: ground, color: ink }}>
      {([...person.name][0] ?? '?').toUpperCase()}
    </span>
  )
}

/** A line with somebody: photo, name, what is said of them and something at the end. The whole line opens the profile. */
export function PersonRow({ person, detail, children }: { person: Person; detail?: ReactNode; children?: ReactNode }): ReactNode {
  const go = useNav((s) => s.go)
  return (
    <li className="flex min-h-16 items-center gap-3">
      <button type="button" onClick={() => go({ name: 'profile', id: person.id })} className="-ml-2 flex min-w-0 flex-1 items-center gap-3 rounded-[14px] p-2 text-left transition-colors hover:bg-white/[0.05]">
        <PersonAvatar person={person} size={48} className="h-12 w-12 text-lg" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{person.name}</span>
          {detail && <span className="block truncate text-[13px] text-fg-muted">{detail}</span>}
        </span>
      </button>
      {children}
    </li>
  )
}

/** Their photo's ground, dark enough to write on it in white. */
export function personField(person: { id: string }): CSSProperties {
  const hex = toneOf(person.id)[0]
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number]
  return { '--field': rgbString(toField({ r, g, b })) } as CSSProperties
}

/** Friend with the song they are listening to. */
export function FriendNow({ friend, className }: { friend: Friend; className?: string }): ReactNode {
  const tr = useT()
  const go = useNav((s) => s.go)
  const now = friend.now!
  return (
    <button
      type="button"
      onClick={() => go({ name: 'profile', id: friend.id })}
      aria-label={tr('friends.listening', { name: friend.name, song: now.title, artist: artistNames(now.artists) })}
      className={cx('flex h-20 min-w-0 items-center gap-3 rounded-[18px] bg-white/[0.07] pr-4 pl-3 text-left transition-colors hover:bg-white/[0.11]', className)}
    >
      <span className="relative shrink-0">
        <Artwork images={now.artwork} size={56} className="h-14 w-14" rounded="rounded-[10px]" />
        <span className="absolute -right-2 -bottom-1.5 rounded-full ring-[3px] ring-ink-850">
          <PersonAvatar person={friend} size={24} className="h-6 w-6 text-[11px]" />
        </span>
      </span>
      <span className="ml-1.5 min-w-0 flex-1">
        <span className="flex items-center gap-2 text-[13px] text-fg-muted">
          <span className="truncate">{friend.name}</span>
          <Equalizer />
        </span>
        <span className="block truncate text-[15px] font-semibold">{now.title}</span>
        <span className="block truncate text-[13px] text-fg-muted">{artistNames(now.artists)}</span>
      </span>
    </button>
  )
}
