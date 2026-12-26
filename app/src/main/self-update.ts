import { createHash } from 'node:crypto'
import { open, mkdir, rm, rename, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * In-app desktop update: download the installer from the update feed's link into a temp folder, check it
 * against the SHA-256 the feed published (which update-signature.ts has checked before), then run it. Pure Node (fetch injected) so it is unit tested.
 */
export interface UpdateRequest {
  url: string
  sha256: string
  version: string
}

export const MAX_UPDATE_BYTES = 600 * 1024 * 1024
const SHA256_RE = /^[0-9a-f]{64}$/i
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,32})?$/

/** Validates what the renderer sent (HTTPS link, hex SHA-256, semver); null when anything is off. */
export function parseUpdateRequest(v: unknown): UpdateRequest | null {
  if (!v || typeof v !== 'object') return null
  const { url, sha256, version } = v as Record<string, unknown>
  if (typeof url !== 'string' || typeof sha256 !== 'string' || typeof version !== 'string') return null
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || !u.hostname) return null
  if (!SHA256_RE.test(sha256.trim()) || !VERSION_RE.test(version.trim())) return null
  return { url: u.toString(), sha256: sha256.trim().toLowerCase(), version: version.trim() }
}

export function installerName(version: string): string {
  return `Nocturne-Setup-${version.replace(/[^0-9A-Za-z.-]/g, '').replace(/\.\.+/g, '')}.exe`
}

export type FetchLike = (url: string) => Promise<Response>

async function sha256Of(file: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex')
  } catch {
    return null
  }
}

/**
 * Downloads `req.url` (redirects followed by `fetchFn`) into `dir`, verifying the hash. Reuses a finished
 * download with the right hash and removes older installers. Resolves to the installer path.
 */
export async function downloadVerified(
  fetchFn: FetchLike,
  req: UpdateRequest,
  dir: string,
  onProgress?: (received: number, total: number) => void
): Promise<string> {
  await mkdir(dir, { recursive: true })
  const name = installerName(req.version)
  const file = join(dir, name)
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (f !== name) await rm(join(dir, f), { force: true }).catch(() => undefined)
  }
  if ((await sha256Of(file)) === req.sha256) {
    onProgress?.(1, 1)
    return file
  }
  const res = await fetchFn(req.url)
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  if (res.url && !res.url.startsWith('https:')) throw new Error('redirected off HTTPS')
  const total = Number(res.headers.get('content-length')) || 0
  if (total > MAX_UPDATE_BYTES) throw new Error('update too large')
  const part = `${file}.part`
  const hash = createHash('sha256')
  const fh = await open(part, 'w')
  let received = 0
  let lastReport = 0
  try {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > MAX_UPDATE_BYTES) throw new Error('update too large')
      hash.update(value)
      await fh.write(value)
      const now = Date.now()
      if (onProgress && now - lastReport >= 200) {
        lastReport = now
        onProgress(received, total)
      }
    }
  } catch (e) {
    await fh.close().catch(() => undefined)
    await rm(part, { force: true })
    throw e
  }
  await fh.close()
  if (hash.digest('hex') !== req.sha256) {
    await rm(part, { force: true })
    throw new Error('checksum mismatch')
  }
  await rename(part, file)
  onProgress?.(received, total || received)
  return file
}

/** Arguments for electron-builder's NSIS installer: silent, as an update, and start the app when done. */
export const NSIS_UPDATE_ARGS = ['/S', '--updated', '--force-run'] as const

/** In-app install works for the installed Windows build only (not portable, AppImage/deb, or dev runs). */
export function selfUpdateSupported(platform: string, packaged: boolean, env: Record<string, string | undefined>): boolean {
  return platform === 'win32' && packaged && !env.PORTABLE_EXECUTABLE_FILE
}
