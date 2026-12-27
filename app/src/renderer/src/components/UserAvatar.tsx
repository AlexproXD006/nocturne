import type { ReactNode } from 'react'
import type { Image } from '../api/types'
import { toneOf } from '../lib/personTone'
import { Artwork, cx } from './common'

/** Profile photo, or the initial of the name. */
export function UserAvatar({ user, size, className }: { user: { id?: string; username: string; displayName?: string; avatar?: Image[] } | undefined; size: number; className: string }): ReactNode {
  if (user?.avatar?.length) return <Artwork images={user.avatar} size={size} round className={cx('shrink-0', className)} />
  // The same colour their friends see.
  const [ground, ink] = toneOf(user?.id ?? '')
  return (
    <span aria-hidden className={cx('flex shrink-0 items-center justify-center rounded-full font-bold', className)} style={{ background: ground, color: ink }}>
      {(user?.displayName || user?.username || '?').slice(0, 1).toUpperCase()}
    </span>
  )
}
