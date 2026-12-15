import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { downloadVerified, installerName, parseUpdateRequest, selfUpdateSupported } from '../../src/main/self-update'

const BODY = new TextEncoder().encode('fake installer bytes')
const SHA = createHash('sha256').update(BODY).digest('hex')
let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nocturne-upd-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const okFetch = (body: Uint8Array = BODY) => {
  let calls = 0
  const fn = async (): Promise<Response> => {
    calls++
    return new Response(body, { status: 200, headers: { 'content-length': String(body.byteLength) } })
  }
  return { fn, calls: () => calls }
}

describe('parseUpdateRequest', () => {
  it('accepts HTTPS links with a hex SHA-256 and a version only', () => {
    expect(parseUpdateRequest({ url: 'https://x.example/descargar/windows', sha256: SHA.toUpperCase(), version: '1.1.6-beta.9' })).toEqual({
      url: 'https://x.example/descargar/windows',
      sha256: SHA,
      version: '1.1.6-beta.9'
    })
    expect(parseUpdateRequest({ url: 'http://x.example/a', sha256: SHA, version: '1.0.0' })).toBeNull()
    expect(parseUpdateRequest({ url: 'file:///c:/evil.exe', sha256: SHA, version: '1.0.0' })).toBeNull()
    expect(parseUpdateRequest({ url: 'https://x.example/a', sha256: 'abc', version: '1.0.0' })).toBeNull()
    expect(parseUpdateRequest({ url: 'https://x.example/a', sha256: SHA, version: '../../x' })).toBeNull()
    expect(parseUpdateRequest(null)).toBeNull()
    expect(installerName('1.2.3')).toBe('Nocturne-Setup-1.2.3.exe')
  })

  it('in-app install only for the installed Windows build', () => {
    expect(selfUpdateSupported('win32', true, {})).toBe(true)
    expect(selfUpdateSupported('win32', true, { PORTABLE_EXECUTABLE_FILE: 'C:\\x.exe' })).toBe(false)
    expect(selfUpdateSupported('win32', false, {})).toBe(false)
    expect(selfUpdateSupported('linux', true, {})).toBe(false)
  })
})

describe('downloadVerified', () => {
  it('downloads, verifies, reports progress and reuses a finished download', async () => {
    const f = okFetch()
    const progress: Array<[number, number]> = []
    const file = await downloadVerified(f.fn, { url: 'https://x/a', sha256: SHA, version: '2.0.0' }, dir, (r, t) => progress.push([r, t]))
    expect(file).toBe(join(dir, 'Nocturne-Setup-2.0.0.exe'))
    expect((await readFile(file)).toString()).toBe('fake installer bytes')
    expect(progress.at(-1)).toEqual([BODY.byteLength, BODY.byteLength])
    await downloadVerified(f.fn, { url: 'https://x/a', sha256: SHA, version: '2.0.0' }, dir)
    expect(f.calls()).toBe(1)
  })

  it('rejects a file whose hash does not match and leaves nothing behind', async () => {
    await expect(downloadVerified(okFetch(new TextEncoder().encode('tampered')).fn, { url: 'https://x/a', sha256: SHA, version: '2.0.0' }, dir)).rejects.toThrow(
      'checksum'
    )
    expect(await readdir(dir)).toEqual([])
  })

  it('fails on HTTP errors and removes older installers', async () => {
    await writeFile(join(dir, 'Nocturne-Setup-1.0.0.exe'), 'old')
    await expect(
      downloadVerified(async () => new Response('nope', { status: 404 }), { url: 'https://x/a', sha256: SHA, version: '2.0.0' }, dir)
    ).rejects.toThrow('HTTP 404')
    expect(await readdir(dir)).toEqual([])
  })
})
