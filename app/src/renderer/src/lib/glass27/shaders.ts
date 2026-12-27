/** The shaders of Glass27 (WebGL 2). Optical model after RustyFiles and amazing-glass: see look.ts. */

export const FULL_VS = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

/** One level of the blur: 13 taps, so that it does not shimmer or show squares (Jimenez, 2014). */
export const DOWN_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel, uSize;
uniform float uLod;
out vec4 o;
vec3 at(vec2 uv, float x, float y) { return textureLod(uTex, uv + uTexel * vec2(x, y), uLod).rgb; }
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec3 c = at(uv, 0., 0.) * 0.125;
  c += (at(uv, -2., 2.) + at(uv, 2., 2.) + at(uv, -2., -2.) + at(uv, 2., -2.)) * 0.03125;
  c += (at(uv, 0., 2.) + at(uv, -2., 0.) + at(uv, 2., 0.) + at(uv, 0., -2.)) * 0.0625;
  c += (at(uv, -1., 1.) + at(uv, 1., 1.) + at(uv, -1., -1.) + at(uv, 1., -1.)) * 0.125;
  o = vec4(c, 1.0);
}`

/** The backdrop as it is, mixed with the one before while the song changes. */
export const WALL_FS = `#version 300 es
precision highp float;
uniform sampler2D uWall, uOld;
uniform vec2 uSize;
uniform float uMix;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  o = vec4(mix(textureLod(uOld, uv, 0.).rgb, textureLod(uWall, uv, 0.).rgb, uMix), 1.0);
}`

/** A quad over the shape and what it needs around it (its shadow). Boxes are CSS px, y down. */
export const PANE_VS = `#version 300 es
uniform vec4 uBox;
uniform vec2 uView;
uniform float uPad;
out vec2 vPos;
void main() {
  vec2 k = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vPos = uBox.xy - uPad + k * (uBox.zw + 2.0 * uPad);
  gl_Position = vec4(vPos.x / uView.x * 2.0 - 1.0, 1.0 - vPos.y / uView.y * 2.0, 0.0, 1.0);
}`

const OPTICS = `
precision highp float;
uniform sampler2D uWall, uOld;
uniform vec2 uView;
uniform vec4 uBox;
uniform float uRadius, uDpr, uMix, uOpacity;
uniform float uFrost, uEdgeFrost, uRim, uThick, uZoom;
uniform float uSat, uBright, uContrast;
uniform vec4 uTint, uWash;
uniform float uLight;
in vec2 vPos;
out vec4 o;

float shape(vec2 p, vec2 h, float r, out vec2 n) {
  vec2 q = abs(p) - (h - r);
  vec2 s = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);
  if (q.x > 0.0 && q.y > 0.0) {
    float l = length(q);
    n = q / l * s;
    return l - r;
  }
  n = q.x > q.y ? vec2(s.x, 0.0) : vec2(0.0, s.y);
  return max(q.x, q.y) - r;
}
float profile(float t) {
  return pow(max(t * (4.0 - t * (6.0 - t * (4.0 - t))), 0.0), 0.25);
}
float rimShift(float t, float B, float T) {
  if (t >= 1.0) return 0.0;
  float a = max(t, 0.001);
  float b = min(a + 0.001, 1.0);
  float inc = atan((profile(b) - profile(a)) / 0.001 * T / B);
  return T * tan(inc - asin(sin(inc) / 1.5));
}
float level(float sigma) { return log2(max(1.0, 1.2 * sigma * uDpr)); }

/* Smooth read of a blurred level (cubic, in four bilinear taps): the plain one shows its squares. */
vec3 cubic(sampler2D tex, vec2 uv, float lod) {
  vec2 size = vec2(textureSize(tex, int(lod)));
  vec2 q = uv * size - 0.5, f = fract(q), i = floor(q);
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 a = (i - 0.5 + w1 / g0) / size, b = (i + 1.5 + w3 / g1) / size;
  float l = floor(lod);
  return g0.y * (g0.x * textureLod(tex, a, l).rgb + g1.x * textureLod(tex, vec2(b.x, a.y), l).rgb)
       + g1.y * (g0.x * textureLod(tex, vec2(a.x, b.y), l).rgb + g1.x * textureLod(tex, b, l).rgb);
}
vec3 one(sampler2D tex, vec2 uv, float lod) {
  if (lod < 1.0) return textureLod(tex, uv, lod).rgb;
  return mix(cubic(tex, uv, floor(lod)), cubic(tex, uv, floor(lod) + 1.0), fract(lod));
}
vec3 backdrop(vec2 px, float lod) {
  vec2 uv = vec2(px.x / uView.x, 1.0 - px.y / uView.y);
  vec3 c = one(uWall, uv, lod);
  return uMix < 1.0 ? mix(one(uOld, uv, lod), c, uMix) : c;
}
vec3 grade(vec3 c) {
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = clamp(mix(vec3(y), c, uSat), 0.0, 1.0);
  return clamp(c * (uBright * uContrast) + 0.5 * (1.0 - uContrast), 0.0, 1.0);
}
`

export const PANE_FS = `#version 300 es
${OPTICS}
uniform float uRimLight, uRimWidth, uInnerLine, uShadow;

void main() {
  vec2 h = uBox.zw * 0.5, p = vPos - uBox.xy - h;
  float r = min(uRadius, min(h.x, h.y)), B = uRim, T = uThick;
  vec2 n, own;
  /* The depth is that of the true outline; the direction, that of a rounder one, which has no seam in the corners. */
  shape(p, h, min(max(r, B), min(h.x, h.y)), n);
  float D = -shape(p, h, r, own);
  float cov = clamp(D * uDpr + 0.5, 0.0, 1.0);

  vec2 n2;
  float away = clamp(shape(p - vec2(0.0, 4.0), h, r, n2) / 22.0, 0.0, 1.0);
  float shadow = uShadow * (1.0 - away) * (1.0 - away) * (1.0 - cov);

  float t = clamp(D / B, 0.0, 1.0);
  float shift = rimShift(t, B, T);
  float frost = level(uFrost) * mix(uEdgeFrost, 1.0, smoothstep(0.0, 1.0, t));
  /* Where the picture is squeezed it is read from a smaller one, or it would sparkle. */
  float squeeze = abs(1.0 + (rimShift(min(t + 0.02, 1.0), B, T) - shift) / (0.02 * B));
  vec3 c = grade(backdrop(vPos - n * shift, max(frost, 0.5 * log2(max(1.0, squeeze)))));
  c = mix(c, uTint.rgb, uTint.a);
  /* No text is on the rim, so the wash leaves it clearer. */
  c = mix(c, uWash.rgb, uWash.a * mix(0.55, 1.0, smoothstep(0.0, 1.0, t)));

  float facing = dot(n, vec2(cos(uLight), sin(uLight)));
  float lit = pow(max(0.0, facing), 1.6), back = pow(max(0.0, -facing), 2.2) * 0.55;
  float d = max(D * uDpr, 0.0), w = max(uRimWidth * uDpr, 1.0);
  float line = exp(-(d / w) * (d / w)) * (0.22 + 0.78 * (lit + back));
  float soft = exp(-d / (0.55 * B * uDpr)) * 0.22 * (lit + 0.6 * back);
  float dz = (d - 1.6 * w) / (0.9 * w);
  c = mix(c, vec3(1.0), min(1.0, (line + soft) * uRimLight));
  c = mix(c, vec3(0.0), exp(-dz * dz) * uInnerLine * (1.0 - lit));
  o = vec4(c * cov, cov + shadow) * uOpacity;
}`

export const LENS_FS = `#version 300 es
${OPTICS}
uniform vec4 uClip;
uniform float uLensBright, uLensTint, uHighlight, uDarkLine, uShadow, uShadowDown, uShadowBlur;

void main() {
  vec2 h = uBox.zw * 0.5, p = vPos - uBox.xy - h;
  float r = min(uRadius, min(h.x, h.y)), B = uRim, T = uThick;
  vec2 n, own;
  shape(p, h, min(max(r, B), min(h.x, h.y)), n);
  float D = -shape(p, h, r, own);
  float cov = clamp(D * uDpr + 0.5, 0.0, 1.0);
  vec2 inside = min(vPos - uClip.xy, uClip.xy + uClip.zw - vPos);
  float shown = clamp(min(inside.x, inside.y) * uDpr + 0.5, 0.0, 1.0) * uOpacity;

  vec2 n2;
  float d2 = shape(p - vec2(0.0, uShadowDown), h, r, n2);
  float shadow = uShadow / (1.0 + exp(clamp(1.702 * d2 / (uShadowBlur * 0.5), -30.0, 30.0))) * (1.0 - cov);

  float t = clamp(D / B, 0.0, 1.0);
  float shift = rimShift(t, B, T);
  float squeeze = abs(1.0 + (rimShift(min(t + 0.02, 1.0), B, T) - shift) / (0.02 * B));
  vec3 c = grade(backdrop(vPos - n * shift - p * (1.0 - 1.0 / uZoom), level(uFrost) + 0.5 * log2(max(1.0, squeeze))));
  /* Its text is the brightest there is, so it can do with less of the wash than the pane. */
  c = mix(c, uWash.rgb, uWash.a * 0.7);
  c = mix(clamp(c * uLensBright, 0.0, 1.0), vec3(1.0), uLensTint);

  float facing = dot(n, vec2(cos(uLight), sin(uLight)));
  float lit = pow(max(0.0, facing), 1.6), back = pow(max(0.0, -facing), 1.6);
  float d = max(D * uDpr, 0.0), w = max(0.9 * uDpr, 1.0);
  float e = (d - 0.8 * w) / w, dz = (d - 2.4 * w) / (1.2 * w);
  c = mix(c, vec3(1.0), min(1.0, (exp(-e * e) * (0.25 + 0.75 * lit) + exp(-d / (0.5 * B * uDpr)) * 0.2 * lit) * uHighlight));
  c = mix(c, vec3(0.0), exp(-dz * dz) * back * uDarkLine);
  o = vec4(c * cov, cov + shadow) * shown;
}`
