import { DEPTH, GLASS, LENS, lensTint, rimWidth, type Box, type Scheme } from './look'
import { DOWN_FS, FULL_VS, LENS_FS, PANE_FS, PANE_VS, WALL_FS } from './shaders'

export interface Pane extends Box {
  radius: number
  opacity: number
}
export interface Lens extends Pane {
  /** What it cannot be seen out of (the list it is in). */
  clip: Box
}
export interface Scene {
  scheme: Scheme
  /** Alpha of the wash of the panes. */
  wash: number
  /** Share of the new backdrop, while it takes the place of the one before. */
  mix: number
  panes: Pane[]
  lens: Lens | null
}

type Uniforms = Record<string, number | readonly number[]>
interface Program {
  id: WebGLProgram
  at: Map<string, WebGLUniformLocation>
}

const SHADOW_PAD = 28

/**
 * Draws the backdrop and the panes of glass on it. Everything behind the glass is known (the wallpaper), so it is
 * drawn when something changes and costs nothing in between, unlike a live `backdrop-filter`.
 */
export class GlassRenderer {
  private readonly gl: WebGL2RenderingContext
  private readonly programs: { down: Program; wall: Program; pane: Program; lens: Program }
  private readonly fbo: WebGLFramebuffer
  private wall: WebGLTexture | null = null
  private old: WebGLTexture | null = null
  private size = { w: 1, h: 1, dpr: 1 }

  /** Throws when WebGL 2 is not there. */
  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' })
    if (!gl) throw new Error('no WebGL 2')
    this.gl = gl
    this.programs = {
      down: this.program(FULL_VS, DOWN_FS),
      wall: this.program(FULL_VS, WALL_FS),
      pane: this.program(PANE_VS, PANE_FS),
      lens: this.program(PANE_VS, LENS_FS)
    }
    this.fbo = gl.createFramebuffer()
    gl.bindVertexArray(gl.createVertexArray())
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  private program(vs: string, fs: string): Program {
    const { gl } = this
    const id = gl.createProgram()
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs]
    ] as const) {
      const sh = gl.createShader(type)!
      gl.shaderSource(sh, source)
      gl.compileShader(sh)
      gl.attachShader(id, sh)
      gl.deleteShader(sh)
    }
    gl.linkProgram(id)
    if (!gl.getProgramParameter(id, gl.LINK_STATUS)) throw new Error(`glass shader: ${gl.getProgramInfoLog(id) ?? ''}`)
    const at = new Map<string, WebGLUniformLocation>()
    const n = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) as number
    for (let i = 0; i < n; i++) {
      const name = gl.getActiveUniform(id, i)!.name
      at.set(name, gl.getUniformLocation(id, name)!)
    }
    return { id, at }
  }

  private use(p: Program, values: Uniforms): void {
    const { gl } = this
    gl.useProgram(p.id)
    for (const [name, v] of Object.entries(values)) {
      const at = p.at.get(name)
      if (!at) continue
      if (typeof v !== 'number') {
        if (v.length === 2) gl.uniform2fv(at, v)
        else gl.uniform4fv(at, v)
      } else if (name === 'uWall' || name === 'uOld' || name === 'uTex') gl.uniform1i(at, v)
      else gl.uniform1f(at, v)
    }
  }

  /** Size of the picture in CSS px. The backdrops have to be given again when it changes. */
  resize(w: number, h: number, dpr: number): void {
    this.size = { w, h, dpr }
    this.canvas.width = Math.round(w * dpr)
    this.canvas.height = Math.round(h * dpr)
  }

  /** A new backdrop (of the size of the canvas). `keep`: the present one stays as the one before, to pass from one to the other. */
  setWall(image: HTMLCanvasElement, keep: boolean): void {
    const { gl } = this
    if (this.old) gl.deleteTexture(this.old)
    this.old = keep ? this.wall : null
    if (!keep && this.wall) gl.deleteTexture(this.wall)
    const { width: w, height: h } = image
    const levels = Math.min(8, Math.floor(Math.log2(Math.max(w, h))) + 1)
    const tex = gl.createTexture()
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    // Every level is a blur of the one before, read while the next one is written.
    gl.disable(gl.BLEND)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo)
    for (let l = 1; l < levels; l++) {
      const [sw, sh] = [Math.max(1, w >> (l - 1)), Math.max(1, h >> (l - 1))]
      const [dw, dh] = [Math.max(1, w >> l), Math.max(1, h >> l)]
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, l - 1)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, l - 1)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, l)
      gl.viewport(0, 0, dw, dh)
      this.use(this.programs.down, { uTex: 0, uTexel: [1 / sw, 1 / sh], uSize: [dw, dh], uLod: 0 })
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels - 1)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.wall = tex
  }

  draw(scene: Scene): void {
    const { gl, size } = this
    if (!this.wall || gl.isContextLost()) return
    const mix = this.old ? scene.mix : 1
    const look = GLASS[scene.scheme]
    const { r, g, b } = look.wash
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.old ?? this.wall)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.wall)
    gl.disable(gl.BLEND)
    this.use(this.programs.wall, { uWall: 0, uOld: 1, uSize: [this.canvas.width, this.canvas.height], uMix: mix })
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.enable(gl.BLEND)
    const common = {
      uWall: 0,
      uOld: 1,
      uView: [size.w, size.h],
      uDpr: size.dpr,
      uMix: mix,
      uSat: look.saturate,
      uBright: look.brightness,
      uContrast: look.contrast,
      uTint: look.tint,
      uLight: (look.light * Math.PI) / 180,
      uWash: [r / 255, g / 255, b / 255, scene.wash],
      uPad: SHADOW_PAD
    }
    for (const p of scene.panes) {
      const rim = rimWidth(p.w, p.h)
      this.use(this.programs.pane, {
        ...common,
        uBox: [p.x, p.y, p.w, p.h],
        uRadius: p.radius,
        uOpacity: p.opacity,
        uFrost: look.frost,
        uEdgeFrost: look.edgeFrost,
        uRim: rim,
        uThick: rim * DEPTH,
        uRimLight: look.rimLight,
        uRimWidth: look.rimWidth,
        uInnerLine: look.innerLine,
        uShadow: scene.scheme === 'dark' ? 0.22 : 0.1
      })
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
    const l = scene.lens
    if (l && l.opacity > 0) {
      const rim = Math.max(1, Math.min(LENS.rimMax, Math.min(l.w, l.h) * LENS.rimShare))
      this.use(this.programs.lens, {
        ...common,
        uBox: [l.x, l.y, l.w, l.h],
        uClip: [l.clip.x, l.clip.y, l.clip.w, l.clip.h],
        uRadius: l.radius,
        uOpacity: l.opacity,
        uFrost: LENS.frost,
        uRim: rim,
        uThick: rim * LENS.depth,
        uZoom: LENS.zoom,
        uLensBright: LENS.brightness,
        uLensTint: lensTint(scene.scheme),
        uHighlight: LENS.highlight,
        uDarkLine: LENS.darkLine,
        uShadow: LENS.shadow,
        uShadowDown: LENS.shadowDown,
        uShadowBlur: LENS.shadowBlur
      })
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
  }

  dispose(): void {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
}
