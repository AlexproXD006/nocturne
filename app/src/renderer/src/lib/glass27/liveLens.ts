import { DEPTH, GLASS, rimShift, rimWidth } from './look'

/** Pixels per pixel of the map: the bend is smooth, so half is enough. */
const STEP = 2
/** What is bent is text more often than not: a touch of blur keeps it from being read. */
const RIM_SOFT = 1.4
/** Largest bend the map can say, px. Its colours are ±127 steps of it. */
export const REACH = 80

/**
 * How the glass of a box bends what is behind it, as the picture an SVG `feDisplacementMap` reads: red and green
 * are the shift (128 = none), blue how much of the frost there is (less at the rim, where the bending is seen).
 */
export function displacementMap(w: number, h: number, radius: number): { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } {
  const width = Math.max(1, Math.ceil(w / STEP))
  const height = Math.max(1, Math.ceil(h / STEP))
  const data = new Uint8ClampedArray(width * height * 4)
  const rim = rimWidth(w, h)
  const [hx, hy] = [w / 2, h / 2]
  const r = Math.min(radius, hx, hy)
  const round = Math.min(Math.max(r, rim), hx, hy)
  const depth = (px: number, py: number, rr: number): [number, number, number] => {
    const [qx, qy] = [Math.abs(px) - (hx - rr), Math.abs(py) - (hy - rr)]
    const [sx, sy] = [px < 0 ? -1 : 1, py < 0 ? -1 : 1]
    if (qx > 0 && qy > 0) {
      const l = Math.hypot(qx, qy)
      return [rr - l, (qx / l) * sx, (qy / l) * sy]
    }
    return qx > qy ? [rr - qx, sx, 0] : [rr - qy, 0, sy]
  }
  const { edgeFrost } = GLASS.dark
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = (x + 0.5) * STEP - hx
      const py = (y + 0.5) * STEP - hy
      const t = Math.min(1, Math.max(0, depth(px, py, r)[0] / rim))
      const [, nx, ny] = depth(px, py, round)
      const s = t < 1 ? rimShift(t, rim, rim * DEPTH) : 0
      const i = (y * width + x) * 4
      data[i] = 128 + (-nx * s * 127) / REACH
      data[i + 1] = 128 + (-ny * s * 127) / REACH
      data[i + 2] = 255 * (edgeFrost + (1 - edgeFrost) * t * t * (3 - 2 * t))
      data[i + 3] = 255
    }
  }
  return { width, height, data }
}

/** The filter of a box: sharp and bent at the rim, frosted inside. `map` is the picture above, as a URL. */
export function lensFilter(id: string, map: string, w: number, h: number): string {
  // The shift of a colour c is scale * (c - 0.5): 128 / 255 is not quite the middle, hence the offset.
  const scale = (REACH * 2 * 255) / 254
  const mid = (0.5 - 128 / 255).toFixed(6)
  return (
    `<filter id="${id}" x="0" y="0" width="${w}" height="${h}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">` +
    `<feImage href="${map}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="raw"/>` +
    `<feColorMatrix in="raw" values="1 0 0 0 ${mid} 0 1 0 0 ${mid} 0 0 1 0 0 0 0 0 1 0" result="map"/>` +
    `<feDisplacementMap in="SourceGraphic" in2="map" scale="${scale.toFixed(3)}" xChannelSelector="R" yChannelSelector="G" result="shifted"/>` +
    `<feGaussianBlur in="shifted" stdDeviation="${RIM_SOFT}" edgeMode="duplicate" result="bent"/>` +
    `<feGaussianBlur in="bent" stdDeviation="${GLASS.dark.frost}" edgeMode="duplicate" result="frost"/>` +
    `<feColorMatrix in="map" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 0" result="how"/>` +
    `<feComposite in="frost" in2="how" operator="in" result="inside"/>` +
    `<feMerge><feMergeNode in="bent"/><feMergeNode in="inside"/></feMerge></filter>`
  )
}
