import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertSignedUpdate, isSigned, signatureUrl, signedText } from '../../src/main/update-signature'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const SHA = 'a'.repeat(64)
const sigOf = (version: string, sha = SHA): string => sign(null, Buffer.from(signedText(version, sha)), privateKey).toString('base64')
const req = { url: 'https://server/descargar/windows', sha256: SHA, version: '2.0.0' }

describe('update signature', () => {
  it('accepts what the release tool signs with the real key', () => {
    // sign_update.py 0.0.0 --sha256 aaaa… (a version that nobody can be offered).
    expect(isSigned({ version: '0.0.0', sha256: SHA }, 'BTGtOO+BMrwDVUbYyc0CPX+xtX2vernEI8rS6DBXo0DZ+q3XDGCR7JmdarbF2b8obxZTF1liCX/V2eoAS4TRAQ==')).toBe(true)
    expect(isSigned({ version: '0.0.1', sha256: SHA }, 'BTGtOO+BMrwDVUbYyc0CPX+xtX2vernEI8rS6DBXo0DZ+q3XDGCR7JmdarbF2b8obxZTF1liCX/V2eoAS4TRAQ==')).toBe(false)
  })

  it('covers the version and the file, and only our key', () => {
    expect(isSigned(req, `${sigOf('2.0.0')}\n`, PUB)).toBe(true)
    expect(isSigned(req, sigOf('2.0.1'), PUB)).toBe(false)
    expect(isSigned(req, sigOf('2.0.0', 'b'.repeat(64)), PUB)).toBe(false)
    expect(isSigned(req, sigOf('2.0.0'))).toBe(false)
    for (const junk of ['', 'no', '<html>404</html>']) expect(isSigned(req, junk, PUB)).toBe(false)
  })

  it('asks the repository, never the server, and refuses anything else', async () => {
    const asked: string[] = []
    const answer = (body: string, status = 200) => async (url: string): Promise<Response> => {
      asked.push(url)
      return new Response(body, { status })
    }
    await expect(assertSignedUpdate(answer(sigOf('2.0.0')), req, '1.5.0', PUB)).resolves.toBeUndefined()
    expect(asked).toEqual([signatureUrl('2.0.0')])
    expect(new URL(asked[0]!).host).toBe('raw.githubusercontent.com')
    await expect(assertSignedUpdate(answer('Not found', 404), req, '1.5.0', PUB)).rejects.toThrow('no signature')
    await expect(assertSignedUpdate(answer(sigOf('1.9.0')), req, '1.5.0', PUB)).rejects.toThrow('bad signature')
  })

  it('does not go back to an older version, even a signed one', async () => {
    const f = async (): Promise<Response> => new Response(sigOf('2.0.0'))
    await expect(assertSignedUpdate(f, req, '2.0.0', PUB)).rejects.toThrow('not newer')
    await expect(assertSignedUpdate(f, req, '2.1.0', PUB)).rejects.toThrow('not newer')
  })
})
