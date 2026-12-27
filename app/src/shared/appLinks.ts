/**
 * Links that open the installed app: `nocturne://open?amigo=<token>&server=<origin>`.
 * Each person has their own server, so no fixed web address can belong to the app: its own scheme is what every system
 * knows it by, and the link says which server it is of. Mirrored in desktop/core/src/links.rs.
 */
export type AppLinkKind = 'amigo' | 'lista' | 'juntos'

export interface AppLink {
  kind: AppLinkKind
  token: string
  /** Origin of the server that made it, such as https://music.example.com */
  server: string
}

export const APP_LINK_SCHEME = 'nocturne'
export const APP_LINK_KINDS: readonly AppLinkKind[] = ['amigo', 'lista', 'juntos']

const MAX_LENGTH = 2048
// By hand: older web views do not see a host in the address of a scheme they do not know.
const LINK = /^nocturne:\/\/open\/?\?([^#]+)$/i
const TOKEN = /^[A-Za-z0-9_-]{8,64}$/
const ORIGIN = /^https?:\/\/[^/?#@\\\s]+\/?$/i

/** The origin in `raw`, or null when it is anything more or less than one. */
function originOf(raw: string): string | null {
  if (!ORIGIN.test(raw)) return null
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}

/** Reads one of our links. Anything else is null: any page or program can hand one to the app. */
export function parseAppLink(url: unknown): AppLink | null {
  if (typeof url !== 'string' || url.length > MAX_LENGTH) return null
  const query = LINK.exec(url)?.[1]
  if (!query) return null
  const params = new URLSearchParams(query)
  const found = APP_LINK_KINDS.flatMap((kind) => params.getAll(kind).map((token) => ({ kind, token })))
  const servers = params.getAll('server')
  if (found.length !== 1 || servers.length !== 1) return null
  const { kind, token } = found[0]!
  const server = originOf(servers[0]!)
  return server && TOKEN.test(token) ? { kind, token, server } : null
}

export function appLink(kind: AppLinkKind, token: string, server: string): string {
  return `${APP_LINK_SCHEME}://open?${new URLSearchParams({ [kind]: token, server })}`
}

/** The same thing in a browser. */
export function webLink({ kind, token, server }: AppLink): string {
  return kind === 'lista' ? `${server}/lista/${token}` : `${server}/app/?${kind}=${token}`
}

/** One of our links among the arguments a program was started with, written again from its checked parts. */
export function appLinkIn(args: readonly string[]): string | null {
  for (const arg of args) {
    const link = parseAppLink(arg)
    if (link) return appLink(link.kind, link.token, link.server)
  }
  return null
}
