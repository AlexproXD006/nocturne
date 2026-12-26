// Generates the iOS app icon (the logo of resources/icon, without rounded corners) and the launch images
// (build/icon.png). Both can come from another square PNG of at least 1024x1024:
//   node scripts/ios-icons.mjs [path/to/icon-1024.png]
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import { fullBleed, renderPng } from './make-icons.mjs'
import { encodePng } from './png.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ASSETS = join(ROOT, 'ios/App/App/Assets.xcassets')
export const BACKGROUND = '#08080b'
/** Plate colour behind transparent corners of the source icon (iOS applies its own mask). */
export const ICON_PLATE = '#0e0e12'

function embed(png) {
  return `data:image/png;base64,${png.toString('base64')}`
}

function rasterize(svg, size, bg = BACKGROUND) {
  const img = new Resvg(svg, { fitTo: { mode: 'width', value: size }, background: bg }).render()
  return encodePng(img.pixels, img.width, img.height, 3)
}

/** Opaque 1024x1024 icon (iOS rejects alpha in the marketing icon and masks the corners itself). */
export function renderIcon(png, size = 1024) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
<rect width="${size}" height="${size}" fill="${ICON_PLATE}"/>
<image href="${embed(png)}" x="0" y="0" width="${size}" height="${size}"/></svg>`
  return rasterize(svg, size, ICON_PLATE)
}

/** Dark launch image with the icon centred at ~22% of the short side. */
export function renderSplash(png, size = 2732) {
  const icon = Math.round(size * 0.22)
  const o = Math.round((size - icon) / 2)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
<rect width="${size}" height="${size}" fill="${BACKGROUND}"/>
<image href="${embed(png)}" x="${o}" y="${o}" width="${icon}" height="${icon}"/></svg>`
  return rasterize(svg, size)
}

export function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG file')
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

export async function makeIosIcons(own) {
  const src = own ?? join(ROOT, 'build/icon.png')
  const png = await readFile(src)
  const { width, height } = pngSize(png)
  if (width !== height || width < 1024) throw new Error(`${src} must be a square PNG of at least 1024x1024 (got ${width}x${height})`)
  const icons = join(ASSETS, 'AppIcon.appiconset')
  const splash = join(ASSETS, 'Splash.imageset')
  await mkdir(icons, { recursive: true })
  await mkdir(splash, { recursive: true })
  const written = [join(icons, 'AppIcon-512@2x.png')]
  await writeFile(written[0], renderIcon(own ? png : renderPng(await fullBleed(), 1024)))
  const s = renderSplash(png)
  for (const n of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
    await writeFile(join(splash, n), s)
    written.push(join(splash, n))
  }
  return written
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const f of await makeIosIcons(process.argv[2] ? resolve(process.argv[2]) : undefined)) console.log('wrote', f)
}
