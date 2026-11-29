import { t } from '../i18n'
import type { PlatformKind } from '../platform'
import type { ShareLink } from '../api/types'

/** "Escucha «Título» de Artista: <link>"; without a link just "Título – Artista". */
export function songShareText(title: string, artist: string, url?: string | null): string {
  if (!url) return artist ? `${title} – ${artist}` : title
  const base = artist ? t('share.text', { title, artist }) : t('share.textNoArtist', { title })
  return `${base}: ${url}`
}

/** Only an https URL from the server is ever shared (never stream / server links). */
export function shareUrlOf(link: ShareLink | null | undefined): string | null {
  const u = link?.found ? (link.url ?? link.spotifyUrl) : null
  return typeof u === 'string' && u.startsWith('https://') ? u : null
}

/** The server must advertise the endpoint (older servers 404). */
export function canFetchShareLink(caps: { shareLink?: boolean } | undefined | null): boolean {
  return caps?.shareLink === true
}

/** Native text share exists in the mobile apps and in browsers with the Web Share API. */
export function canNativeShareText(kind: PlatformKind, nav: { share?: unknown } | undefined = typeof navigator === 'undefined' ? undefined : navigator): boolean {
  if (kind === 'android' || kind === 'ios') return true
  if (kind === 'desktop') return false
  return typeof nav?.share === 'function'
}

export type TextShareResult = 'shared' | 'cancelled'

function isCancel(err: unknown): boolean {
  const e = err as { name?: string; message?: string } | null
  return e?.name === 'AbortError' || /cancel/i.test(e?.message ?? '')
}

export async function nativeShareText(kind: PlatformKind, text: string, title?: string): Promise<TextShareResult> {
  try {
    if (kind === 'android' || kind === 'ios') {
      const { Share } = await import('@capacitor/share')
      await Share.share({ title, text, dialogTitle: title })
    } else {
      await navigator.share({ title, text })
    }
    return 'shared'
  } catch (err) {
    if (isCancel(err)) return 'cancelled'
    throw err
  }
}

export async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0'
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand('copy')
  ta.remove()
  if (!ok) throw new Error('copy failed')
}
