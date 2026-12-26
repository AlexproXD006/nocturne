import { createPublicKey, verify } from 'node:crypto'
import { isNewerVersion } from '../shared/version'
import type { FetchLike, UpdateRequest } from './self-update'

/**
 * The music server says which update there is and where; this says whether to trust it. Each Windows installer is
 * signed when it is released, with a key that is kept off the servers, and the signature is published in Nocturne's
 * repository. So a server that has been broken into cannot make the desktop app install something else.
 * (Android needs none of this: the system only takes updates signed with the key of the installed app.)
 */
export const UPDATE_PUBLIC_KEY = 'MCowBQYDK2VwAyEAqVJnddM0TZTCPr5bLEb6MB5CdCDJQExOSEFV//YBcMc='
const SIGNATURES = 'https://raw.githubusercontent.com/AlexproXD006/nocturne/main/updates/windows'

export const signatureUrl = (version: string): string => `${SIGNATURES}/${encodeURIComponent(version)}.sig`

/** What gets signed. `release/sign_update.py` writes the same. */
export const signedText = (version: string, sha256: string): string => `nocturne-update\nwindows\n${version}\n${sha256}\n`

export function isSigned(req: Pick<UpdateRequest, 'version' | 'sha256'>, signature: string, publicKey = UPDATE_PUBLIC_KEY): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
    return verify(null, Buffer.from(signedText(req.version, req.sha256)), key, Buffer.from(signature.trim(), 'base64'))
  } catch {
    return false
  }
}

/** Throws unless the update is newer than what is installed (an old, signed one could be offered again) and signed. */
export async function assertSignedUpdate(fetchFn: FetchLike, req: UpdateRequest, installed: string, publicKey?: string): Promise<void> {
  if (!isNewerVersion(req.version, installed)) throw new Error('not newer')
  const res = await fetchFn(signatureUrl(req.version))
  if (!res.ok) throw new Error(`no signature: HTTP ${res.status}`)
  if (!isSigned(req, (await res.text()).slice(0, 200), publicKey)) throw new Error('bad signature')
}
