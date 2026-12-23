// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { build } from 'vite'
import { appCacheId } from '../../vite.web.config'

const root = mkdtempSync(join(tmpdir(), 'nocturne-web-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

async function buildWeb(mode: 'hosted' | 'production'): Promise<string> {
  const outDir = join(root, mode)
  await build({ configFile: resolve(__dirname, '../../vite.web.config.ts'), mode, logLevel: 'silent', build: { outDir } })
  return outDir
}

describe('stored version id', () => {
  it('is the same for the same content and changes with the content of one file', () => {
    const dir = mkdtempSync(join(root, 'id-'))
    const files = ['index.html', 'manifest.json']
    for (const file of files) writeFileSync(join(dir, file), file)
    const id = appCacheId(dir, files)
    expect(appCacheId(dir, [...files].reverse())).toBe(id)
    writeFileSync(join(dir, 'index.html'), 'another page')
    expect(appCacheId(dir, files)).not.toBe(id)
  })
})

describe('web build', () => {
  it('hosted: writes sw.js listing every file index.html cites', { timeout: 120_000 }, async () => {
    const out = await buildWeb('hosted')
    const sw = readFileSync(join(out, 'sw.js'), 'utf8')
    const cited = [...readFileSync(join(out, 'index.html'), 'utf8').matchAll(/(?:src|href)="(?:\/app\/|\.\/)([^"]+)"/g)].map((m) => m[1]!)
    expect(cited.length).toBeGreaterThanOrEqual(5)
    for (const file of [...cited, 'index.html']) expect(sw).toMatch(new RegExp(`["'\`]${file.replaceAll('.', '\\.')}["'\`]`))
    expect(sw).not.toMatch(/\.map["'`]/)
    expect(sw).not.toContain('__APP_')
  })

  it('default (Android): no service worker', { timeout: 120_000 }, async () => {
    const out = await buildWeb('production')
    expect(existsSync(join(out, 'index.html'))).toBe(true)
    expect(existsSync(join(out, 'sw.js'))).toBe(false)
  })
})
