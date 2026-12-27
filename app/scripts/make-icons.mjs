// Rasterizes resources/icon/icon.svg into the desktop and web icons (and exports what
// patch-android.mjs needs for the launcher icons). The foil moon of the logo is an image,
// resources/icon/moon.png, that the SVG files name; moon-384.webp is the one that travels in the web icon.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import { encodePng } from './png.mjs'
import pngToIco from 'png-to-ico'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]

const WEB_DIR = join(ROOT, 'src/renderer/public')

/** An SVG of resources/icon with the moon inside, ready to render or to serve. */
export async function readIcon(name, moon = 'moon.png') {
  const dir = join(ROOT, 'resources/icon')
  const svg = await readFile(join(dir, name), 'utf8')
  if (!svg.includes('href="moon.png"')) return svg
  const image = (await readFile(join(dir, moon))).toString('base64')
  return svg.replace('href="moon.png"', `href="data:image/${moon.split('.').pop()};base64,${image}"`)
}

/** Averages each k x k block of premultiplied RGBA pixels, and undoes the premultiplication. */
export function shrink(pixels, size, k) {
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0]
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < k; i++) {
          const at = ((y * k + j) * size * k + x * k + i) * 4
          for (let c = 0; c < 4; c++) sum[c] += pixels[at + c]
        }
      }
      const at = (y * size + x) * 4
      for (let c = 0; c < 3; c++) out[at + c] = sum[3] ? Math.min(255, Math.round((sum[c] * 255) / sum[3])) : 0
      out[at + 3] = Math.round(sum[3] / (k * k))
    }
  }
  return out
}

/**
 * Renders an SVG string to a square PNG buffer of the given pixel size. Small ones are drawn large and
 * averaged: the detail of the moon would turn into noise if it were scaled down in one go.
 */
export function renderPng(svg, size) {
  const k = Math.max(1, Math.round(1024 / size))
  const image = new Resvg(svg, { fitTo: { mode: 'width', value: size * k }, background: 'rgba(0,0,0,0)' }).render()
  return k === 1 ? image.asPng() : encodePng(shrink(image.pixels, size, k), size, size, 4)
}

/** The logo on a background that reaches the edges, for the systems that cut the corners themselves. */
export async function fullBleed() {
  const layer = async (name) => `<image href="data:image/png;base64,${renderPng(await readIcon(name), 1024).toString('base64')}" width="1024" height="1024"/>`
  const [back, front] = await Promise.all([layer('background.svg'), layer('foreground.svg')])
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${back}<g transform="translate(512 512) scale(1.12) translate(-512 -512)">${front}</g></svg>`
}

/** The icons of the web app: the tab, the home screen and the logo inside the app. */
/** The logo without its tile, cut to its edges: what the app shows on its own dark background. */
export async function bareLogo() {
  const svg = await readIcon('foreground.svg', 'moon-384.webp')
  return svg.replace(/viewBox="[^"]+" width="\d+" height="\d+"/, 'viewBox="204 240 572 572" width="572" height="572"')
}

export async function makeWebIcons(outDir = WEB_DIR) {
  const png = await readIcon('icon.svg')
  const svg = await readIcon('icon.svg', 'moon-384.webp')
  const files = {
    'icon.svg': svg,
    'favicon.svg': svg,
    'logo.svg': await bareLogo(),
    'icon-192.png': renderPng(png, 192),
    'icon-512.png': renderPng(png, 512),
    'apple-touch-icon.png': renderPng(await fullBleed(), 180)
  }
  await Promise.all(Object.entries(files).map(([name, data]) => writeFile(join(outDir, name), data)))
  return Object.keys(files).map((name) => join(outDir, name))
}

export async function makeIcons(outDir = join(ROOT, 'build')) {
  const svg = await readIcon('icon.svg')
  await mkdir(outDir, { recursive: true })
  const written = []
  for (const size of [1024, 512]) {
    const file = join(outDir, size === 1024 ? 'icon.png' : 'icon-512.png')
    await writeFile(file, renderPng(svg, size))
    written.push(file)
  }
  const ico = await pngToIco(ICO_SIZES.map((s) => renderPng(svg, s)))
  const icoFile = join(outDir, 'icon.ico')
  await writeFile(icoFile, ico)
  written.push(icoFile)
  return written
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.all([makeIcons(), makeWebIcons()]).then(
    (files) => files.flat().forEach((f) => console.log('wrote', f)),
    (err) => {
      console.error(err)
      process.exit(1)
    }
  )
}
