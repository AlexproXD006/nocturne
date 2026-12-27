import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AppWindow, Download, ExternalLink } from 'lucide-react'
import { describeError } from '../api/errors'
import { useT } from '../i18n'
import { appLink, openInApp, webLink } from '../lib/appLinks'
import { api, platform, useSession } from '../services'
import { useAppLinks, type OpenedLink } from '../store/appLinks'
import { useNav } from '../store/nav'
import { useUi } from '../store/ui'
import { InviteDialog } from './FriendDialogs'
import { Modal } from './Modal'
import { JoinTogetherDialog } from './Together'

/** In a browser: go on here, or in the app if there is one. */
function OpenInAppDialog({ link, server, onHere }: { link: OpenedLink; server: string; onHere: () => void }): ReactNode {
  const tr = useT()
  const [missing, setMissing] = useState(false)
  const stop = useRef<() => void>(undefined)
  useEffect(() => () => stop.current?.(), [])
  const open = (): void => {
    stop.current?.()
    setMissing(false)
    stop.current = openInApp(appLink(link.kind, link.token, server), setMissing)
  }
  return (
    <Modal
      title={tr('links.openTitle')}
      description={tr('links.openHint')}
      onClose={onHere}
      footer={
        <>
          <button type="button" onClick={onHere} className="btn btn-quiet">
            {tr('links.here')}
          </button>
          <button type="button" data-autofocus onClick={open} className="btn btn-main">
            <AppWindow /> {tr('links.openApp')}
          </button>
        </>
      }
    >
      <div role="status">
        {missing && (
          <>
            <p className="mb-3 text-[15px]">{tr('links.missing')}</p>
            {/* In another tab: this one still has the link. */}
            <a href="/descargar" target="_blank" rel="noopener" className="btn btn-quiet">
              <Download /> {tr('links.getApp')}
            </a>
          </>
        )}
      </div>
    </Modal>
  )
}

/** The link is of a server that this app is not signed in to: its token stays here, and so does the session. */
function OtherServerDialog({ server, mine, url, onClose }: { server: string; mine: string; url: string; onClose: () => void }): ReactNode {
  const tr = useT()
  const toast = useUi((s) => s.toast)
  const open = (): void => {
    platform.openExternal(url).catch((err: unknown) => toast(describeError(err), 'error'))
    onClose()
  }
  return (
    <Modal
      title={tr('links.otherTitle')}
      onClose={onClose}
      footer={
        <>
          <button type="button" data-autofocus onClick={onClose} className="btn btn-quiet">
            {tr('common.cancel')}
          </button>
          <button type="button" onClick={open} className="btn btn-main">
            <ExternalLink /> {tr('links.openBrowser')}
          </button>
        </>
      }
    >
      <p className="text-[15px] font-semibold break-all">{server}</p>
      <p className="mt-2 text-sm break-words text-fg-muted">{tr('links.otherHint', { server: mine })}</p>
    </Modal>
  )
}

/** Goes to the page of a playlist that somebody shared. */
function OpenSharedPlaylist({ token, onClose }: { token: string; onClose: () => void }): ReactNode {
  useEffect(() => {
    let gone = false
    api
      .sharedPlaylist(token)
      .then((p) => {
        if (!gone) useNav.getState().go({ name: 'playlist', id: p.id })
      })
      .catch((err: unknown) => {
        if (!gone) useUi.getState().toast(describeError(err), 'error')
      })
      .finally(() => {
        if (!gone) onClose()
      })
    return () => {
      gone = true
    }
    // Only the token decides what is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])
  return null
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** Opens the links of store/appLinks. `ready`: there is a session, and nothing stands in front of the app. */
export function AppLinksHost({ ready }: { ready: boolean }): ReactNode {
  const link = useAppLinks((s) => s.link)
  const { goOnHere, close } = useAppLinks.getState()
  const serverUrl = useSession((s) => s.session?.serverUrl)
  const mine = serverUrl ? originOf(serverUrl) : null
  const opening = ready && link !== null && !link.ask
  // Whatever it opens would be behind the full screen player.
  useEffect(() => {
    if (opening) useUi.getState().setFullscreen(false)
  }, [opening, link?.id])

  if (!link) return null
  if (link.ask && platform.hostedOrigin) return <OpenInAppDialog key={link.id} link={link} server={platform.hostedOrigin} onHere={goOnHere} />
  if (!opening) return null
  const onClose = (): void => close(link.id)
  if (link.server && link.server !== mine) {
    return <OtherServerDialog key={link.id} server={link.server} mine={mine ?? ''} url={webLink({ ...link, server: link.server })} onClose={onClose} />
  }
  switch (link.kind) {
    case 'amigo':
      return <InviteDialog key={link.id} token={link.token} onClose={onClose} />
    case 'lista':
      return <OpenSharedPlaylist key={link.id} token={link.token} onClose={onClose} />
    case 'juntos':
      return <JoinTogetherDialog key={link.id} code={link.token} onClose={onClose} />
  }
}
