import type { ReactNode } from 'react'
import { LyricsEditDialog } from '../pages/admin/LyricsEditDialog'
import { useLyricsEditor } from '../store/lyricsEditor'
import { isAdmin } from '../store/session'
import { useSession } from '../services'

/** Renders the lyrics editor for the globally selected track (mounted once in App); every signed-in user. */
export function LyricsEditorHost(): ReactNode {
  const track = useLyricsEditor((s) => s.track)
  const close = useLyricsEditor((s) => s.close)
  const me = useSession((s) => s.session?.user.id)
  const admin = useSession((s) => isAdmin(s))
  if (!track) return null
  return <LyricsEditDialog key={track.id} track={track} userMode currentUserId={me} isAdmin={admin} onClose={close} />
}
