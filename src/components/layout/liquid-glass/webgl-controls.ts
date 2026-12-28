/**
 * Shared WebGL2 (`#version 300 es`) Liquid Glass Optical Controls Renderer.
 *
 * Architecture & optical pipeline inspired by `liquidglass.onemorethink.dev` v4.0:
 * - Single shared offscreen WebGL2 context across all Switch & LiquidCheckbox controls
 *   (zero WebGL context-limit exhaustion even on Settings pages with 15+ controls).
 * - True `#version 300 es` convex lens shader:
 *   - G2-continuous squircle SDF (corner smoothing = 0.8125)
 *   - Convex dome height field with 1.4 centre flatness:
 *     `h = sqrt(1 - (1 - clamp(-dist / bevel, 0, 1)^(1/1.4))^2)`
 *   - Finite-difference 3D surface normals (delta = 1.25, normal strength = 42.0)
 *   - Radial magnification + curved bezel refraction + RGB chromatic dispersion (`1 ± disp*0.35`)
 *   - Smooth mipmap-LOD frost blur (`mix(uBlurC, uBlurE, pow(edge, 1.3))`)
 *   - Linear-to-sRGB gamma-calibrated inner shading & top reflection (`pow(..., 1/2.2)`)
 *   - Studio + pointer-tracking directional Fresnel rim light (warm-to-cool spectral tint)
 *   - Warm underside caustic bounce (`vec3(1.0, 0.92, 0.86)`)
 *   - Dual near + far SDF drop shadows
 * - "Free at rest": renders on demand and immediately stops consuming GPU when springs settle.
 * - Automatic graceful fallback to CSS/SVG when WebGL2 is unavailable, context is lost,
 *   or reduced-transparency/reduced-motion/forced-colors is active.
 */

export interface LensTokens {
  frostRgb: [number, number, number]
  rim: number
  inner: number
  topRefl: number
  caustic: number
  shadowOpacity: number
  shadowSoft: number
  shadowOffsetY: number
  blurShift: number
}

export const CONTROL_TOKENS: Record<'light' | 'dark', LensTokens> = {
  light: {
    frostRgb: [0.99, 0.99, 1.0],
    rim: 0.42,
    inner: 0.5,
    topRefl: 0.28,
    caustic: 0.14,
    shadowOpacity: 0.2,
    shadowSoft: 20,
    shadowOffsetY: 9,
    blurShift: 0,
  },
  dark: {
    frostRgb: [0.97, 0.975, 1.0],
    rim: 0.38,
    inner: 0.42,
    topRefl: 0.1,
    caustic: 0.08,
    shadowOpacity: 0.42,
    shadowSoft: 24,
    shadowOffsetY: 11,
    blurShift: 0.15,
  },
}

export interface LensRenderParams {
  /** Logical canvas size in CSS px (includes shadow/overhang padding). */
  canvasWidth: number
  canvasHeight: number
  /** Device pixel ratio (clamped <= 2). */
  dpr: number
  /** Lens center in CSS px relative to canvas top-left. */
  cx: number
  cy: number
  /** Lens width & height in CSS px. */
  lensWidth: number
  lensHeight: number
  /** Corner radius in CSS px (capsule when >= min(w,h)/2). */
  radius: number
  /** Corner squircle blend: 0 = circular capsule, 1 = G2 squircle (0.8125). */
  squircle: number
  /** Bezel width in CSS px. */
  bezel: number
  /** Refraction displacement amplitude in CSS px. */
  refraction: number
  /** Chromatic dispersion strength (0..3.5). */
  dispersion: number
  /** Interior magnification factor (0..0.16). */
  magnify: number
  /** 0 = crystal clear refractive lens, 1 = opaque frosted porcelain white. */
  frost: number
  /** Center & edge mipmap blur LODs. */
  blurCenter: number
  blurEdge: number
  /** Normalized pointer-relative light vector [-1..1] and blend weight [0..1]. */
  lightX: number
  lightY: number
  lightMix: number
  /** Optional press glow intensity [0..1]. */
  pressGlow: number
  /** Theme polarity. */
  isDark: boolean
}

export interface SwitchOpticsState {
  scaleX: number
  scaleY: number
  frost: number
  bezel: number
  refraction: number
  dispersion: number
  magnify: number
  blurCenter: number
  blurEdge: number
}

/**
 * Computes smoothly morphed Switch optical parameters from `lift` [0..1.25] and
 * velocity-driven `stretch` [0..0.25], matching liquidglass.onemorethink.dev's
 * opaque-white-to-clear-magnifying-lens transition (`lensScale: 1.55`, `refraction: 26`, `disp: 3`).
 */
export function morphSwitchOptics(
  lift: number,
  stretch: number,
  restWidth: number,
  restHeight: number,
  liftedWidth: number,
  liftedHeight: number,
): SwitchOpticsState {
  const l = Math.max(0, Math.min(1.25, lift))
  const cl = Math.max(0, Math.min(1, l))
  const st = Math.max(0, Math.min(0.25, stretch)) * cl

  // Smoothly crossfade from solid white pill to crystal clear magnifying glass lens
  const clearPhase = Math.max(0, Math.min(1, cl * 1.45))
  const clearSmooth = clearPhase * clearPhase * (3 - 2 * clearPhase)
  const frost = Math.max(0, 1 - clearSmooth)

  const targetW = restWidth + (liftedWidth - restWidth) * l
  const targetH = restHeight + (liftedHeight - restHeight) * l
  const scaleX = (targetW / restWidth) * (1 + st)
  const scaleY = targetH / restHeight / Math.sqrt(1 + st)

  // Proportional design-unit optical depth (scaled to component height)
  const scaleFactor = restHeight / 24
  return {
    scaleX,
    scaleY,
    frost,
    bezel: (7.5 + 8.5 * clearSmooth) * scaleFactor,
    refraction: 17.0 * clearSmooth * scaleFactor,
    dispersion: 2.8 * clearSmooth,
    magnify: 0.088 * clearSmooth,
    blurCenter: 0.14 * (1 - clearSmooth * 0.65),
    blurEdge: 0.85 * clearSmooth,
  }
}

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](
  vec2(-1.0, -1.0),
  vec2( 3.0, -1.0),
  vec2(-1.0,  3.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBack;
uniform vec2 uRes;          // canvas size in CSS px
uniform vec2 uCenter;       // lens center in CSS px (top-left origin)
uniform vec2 uHalfSize;     // lens half-width, half-height in CSS px
uniform vec4 uGeom;         // x: radius, y: squircleMix, z: bevel, w: refract
uniform vec4 uOptics;       // x: disp, y: mag, z: frost, w: pressGlow
uniform vec4 uBlur;         // x: blurC, y: blurE, z: blurShift, w: dpr
uniform vec4 uLight;        // x: lightX, y: lightY, z: lightMix, w: isDark
uniform vec4 uToneA;        // x: rim, y: inner, z: topRefl, w: caustic
uniform vec4 uToneB;        // x: shadowOp, y: shadowSoft, z: shadowOffY, w: unused
uniform vec3 uFrostRgb;

// Rounded-box SDF with optional G2-continuous squircle corner blend (0.8125 smoothing)
float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float sdSquircleBox(vec2 p, vec2 b, float r) {
  float rr = min(r, min(b.x, b.y));
  vec2 inner = max(b - vec2(rr), vec2(0.0));
  vec2 q = abs(p) - inner;
  if (q.x > 0.0 && q.y > 0.0 && rr > 0.5) {
    // Superellipse exponent tuned to match 0.8125 squircle continuity
    vec2 u = q / rr;
    float pExp = 2.65;
    float dNorm = pow(pow(u.x, pExp) + pow(u.y, pExp), 1.0 / pExp) - 1.0;
    return dNorm * rr;
  }
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rr;
}

float sdLens(vec2 p, vec2 b, float r, float sqMix) {
  float dCirc = sdRoundedBox(p, b, r);
  if (sqMix <= 0.001) return dCirc;
  float dSq = sdSquircleBox(p, b, r);
  return mix(dCirc, dSq, sqMix);
}

// Convex dome height field with 1.4 centre flatness (1 / 1.4 = 0.7142857142857143)
float domeHeight(float dist, float bevel) {
  float t = clamp(-dist / max(bevel, 1e-3), 0.0, 1.0);
  float u = 1.0 - pow(t, 0.7142857142857143);
  return sqrt(max(0.0, 1.0 - u * u));
}

  vec4 sampleBack(vec2 px, float lod) {
    vec2 uv = clamp(px / uRes, vec2(0.001), vec2(0.999));
    vec4 s = textureLod(uBack, uv, max(lod, 0.0));
    vec3 straight = s.a > 1e-3 ? clamp(s.rgb / s.a, 0.0, 1.0) : vec3(0.0);
    return vec4(straight, s.a);
  }

void main() {
  // Convert fragment coordinate to top-left CSS pixel coordinates
  vec2 px = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  vec2 local = px - uCenter;

  float radius = min(uGeom.x, min(uHalfSize.x, uHalfSize.y));
  float sqMix = uGeom.y;
  float bevel = max(uGeom.z, 1.0);
  float refractAmp = uGeom.w;

  float dispAmt = uOptics.x;
  float magAmt = uOptics.y;
  float frostAmt = clamp(uOptics.z, 0.0, 1.0);
  float pressGlow = clamp(uOptics.w, 0.0, 1.0);

  float blurC = uBlur.x;
  float blurE = uBlur.y;
  float blurShift = uBlur.z;
  float dpr = max(uBlur.w, 1.0);

  float isDark = uLight.w;

  // Base backdrop (unrefracted track/surface underneath)
  vec4 back = sampleBack(px, 0.0);

  float dist = sdLens(local, uHalfSize, radius, sqMix);

  // Dual near + far SDF drop shadow underneath the lens (proportionally scaled + margin-faded so small canvases never clip)
  float sizeScale = clamp(min(uHalfSize.x, uHalfSize.y) / 14.0, 0.52, 1.0);
  float shOffY = uToneB.z * 0.36 * sizeScale;
  float shSoft = max(2.0, uToneB.y * 0.36 * sizeScale);
  float dNear = sdLens(local - vec2(0.0, shOffY * 0.55), uHalfSize, radius, sqMix);
  float dFar = sdLens(local - vec2(0.0, shOffY * 1.35), uHalfSize, radius, sqMix);

  float edgeDistX = min(px.x, uRes.x - px.x);
  float edgeDistY = min(px.y, uRes.y - px.y);
  float edgeFade = smoothstep(0.0, 3.5, min(edgeDistX, edgeDistY));

  float nearA = (1.0 - smoothstep(-1.2, shSoft * 0.60, dNear)) * uToneB.x * 0.62;
  float farA = (1.0 - smoothstep(-2.4, shSoft * 1.32, dFar)) * uToneB.x * 0.38;
  float shadowA = clamp(nearA + farA, 0.0, 0.62) * edgeFade * (1.0 - smoothstep(-0.75, 0.25, -dist));

  // Exact Porter-Duff straight-alpha compositing: shadow (black) OVER back
  float outA = shadowA + back.a * (1.0 - shadowA);
  vec3 outRgb = outA > 1e-4 ? (back.rgb * back.a * (1.0 - shadowA)) / outA : vec3(0.0);

  // Anti-aliased lens coverage mask
  float aa = max(0.6 / dpr, 0.45);
  float mask = 1.0 - smoothstep(-aa, aa, dist);
  if (mask <= 0.001) {
    fragColor = vec4(outRgb, outA);
    return;
  }

  // Height field & finite-difference 3D surface normal
  float h = domeHeight(dist, bevel);
  float delta = 0.65;
  float dxDist = sdLens(local + vec2(delta, 0.0), uHalfSize, radius, sqMix);
  float dyDist = sdLens(local + vec2(0.0, delta), uHalfSize, radius, sqMix);
  float hx = domeHeight(dxDist, bevel);
  float hy = domeHeight(dyDist, bevel);

  vec2 gradH = vec2(hx - h, hy - h) / delta;
  vec3 normal = normalize(vec3(-gradH * 14.0, 1.0));

  vec2 sdfGrad = vec2(dxDist - dist, dyDist - dist);
  float sdfLen = length(sdfGrad);
  vec2 sdfDir = sdfLen > 1e-4 ? sdfGrad / sdfLen : vec2(0.0);

  // Curved bezel edge factor & radial magnification + rim refraction
  float edge = smoothstep(bevel * 0.92, 0.0, -dist);
  float depth = clamp(-dist / bevel, 0.0, 1.0);
  vec2 magnified = local / (magAmt * h + 1.0);
  vec2 refr = -sdfDir * refractAmp * pow(edge, 1.55);

  float lod = max(mix(blurC, blurE, pow(edge, 1.3)) + blurShift, 0.0);

  // RGB chromatic dispersion sampling (R: 1+disp, G: 1, B: 1-disp)
  float disp = dispAmt * 0.18;
  vec2 baseSamplePx = uCenter + magnified;
  vec4 sR = sampleBack(baseSamplePx + refr * (1.0 + disp), lod);
  vec4 sG = sampleBack(baseSamplePx + refr, lod);
  vec4 sB = sampleBack(baseSamplePx + refr * (1.0 - disp), lod);

  // Premultiplied -> straight backdrop color for glass optical transmission
  vec3 refrRgb = vec3(sR.r, sG.g, sB.b);
  float refrA = clamp(max(sG.a, max(sR.a, sB.a)), 0.0, 1.0);

  // Subtle translucent glass tint over empty/transparent background regions
  vec3 ambientTint = mix(vec3(0.95, 0.96, 0.99), vec3(0.16, 0.17, 0.20), isDark);
  vec3 glassBg = mix(ambientTint, refrRgb, refrA);

  // Subtle saturation boost + crisp crystalline surface clarity inside clear glass
  float luma = dot(glassBg, vec3(0.299, 0.587, 0.114));
  glassBg = clamp(mix(vec3(luma), glassBg, mix(1.16, 1.0, frostAmt)), 0.0, 1.0);
  glassBg = mix(glassBg, vec3(1.0), 0.13 * (1.0 - frostAmt) * (1.0 - isDark * 0.72));

  // Inner glass shading & top sky reflection (gamma-calibrated 1/2.2 curve)
  float innerShade = pow(clamp(1.0 - depth * 0.65, 0.0, 1.0), 1.6);
  float innerDark = mix(0.08, 0.16, isDark) * uToneA.y * (1.0 - frostAmt) * innerShade;
  glassBg *= (1.0 - innerDark);

  // Soft top curved dome reflection
  float topY = clamp(-local.y / max(uHalfSize.y, 1.0), 0.0, 1.0);
  float topArc = smoothstep(0.16, 0.90, topY) * smoothstep(0.0, 0.52, depth);
  float topReflVal = pow(topArc, 0.45454545) * uToneA.z * (1.0 - frostAmt * 0.72);
  glassBg = mix(glassBg, vec3(1.0), clamp(topReflVal * 0.54, 0.0, 0.52));

  // Studio directional + pointer-tracking specular rim light
  vec2 n2 = normalize(sdfDir + vec2(1e-5));
  vec2 studioDir = normalize(vec2(-0.68, -0.73));
  vec2 ptrDir = normalize(vec2(uLight.x, uLight.y) + vec2(1e-5));
  vec2 lightDir = normalize(mix(studioDir, ptrDir, uLight.z * 0.55));

  float facing = dot(n2, lightDir);
  // Twin-lobe specular: bright primary rim facing light + subtle secondary bounce opposite
  float primaryRim = pow(max(0.0, facing), 2.1);
  float oppositeRim = pow(max(0.0, -facing), 2.3) * 0.56;
  float hairline = exp(-pow((-dist - 0.65) / 0.85, 2.0));
  float rimBand = smoothstep(bevel * 0.65, 0.0, -dist);

  // Warm-to-cool spectral rim tint (matches liquidglass.onemorethink.dev)
  vec3 warmTint = vec3(1.12, 0.98, 0.88);
  vec3 coolTint = vec3(0.84, 0.93, 1.12);
  vec3 rimColor = mix(coolTint, warmTint, clamp(facing * 0.5 + 0.5, 0.0, 1.0));
  float rimStrength = (primaryRim * 1.25 + oppositeRim + 0.18) * uToneA.x;
  float fresnel = pow(clamp(1.0 - normal.z, 0.0, 1.0), 4.2) * 0.25;

  // Warm underside caustic glow (concentrated near bottom inner bevel)
  float downFace = clamp(n2.y, 0.0, 1.0);
  float causticZone = smoothstep(0.05, 0.78, edge) * smoothstep(0.98, 0.3, edge);
  vec3 caustic = vec3(1.0, 0.92, 0.86) * causticZone * downFace * uToneA.w * 1.2 * (1.0 - frostAmt * 0.8);

  // Subtle radial press light bloom
  float radialDist = length(local / max(uHalfSize, vec2(1.0)));
  float bloom = exp(-radialDist * radialDist * 1.6) * pressGlow * mix(0.22, 0.14, isDark);

  vec3 clearGlass = glassBg + caustic + rimColor * (hairline * rimStrength * 1.55 + rimBand * fresnel) + vec3(bloom);

  // Subtle dark outer edge definition on light mode so crystal clear glass reads sharply on white
  float outerCrisp = exp(-pow((-dist - 0.35) / 0.55, 2.0)) * mix(0.11, 0.04, isDark) * (1.0 - frostAmt * 0.5);
  clearGlass *= (1.0 - outerCrisp);

  // Opaque resting porcelain white pill (when frost -> 1)
  vec3 restingPill = uFrostRgb;
  // Add gentle 3D porcelain shading to resting pill
  float restTopLight = smoothstep(-0.3, 0.9, -local.y / max(uHalfSize.y, 1.0)) * 0.035;
  float restBotShade = smoothstep(0.2, 1.0, local.y / max(uHalfSize.y, 1.0)) * mix(0.045, 0.08, isDark);
  restingPill = clamp(restingPill + restTopLight - restBotShade, 0.0, 1.0);
  // Crisp hairline on resting pill
  restingPill = mix(restingPill, vec3(1.0), hairline * mix(0.35, 0.22, isDark));

  vec3 finalLensRgb = mix(clearGlass, restingPill, frostAmt);
  // Glass alpha: opaque when resting pill, crystal-clear translucent (but visible over canvas) when lifted
  float lensAlpha = mix(clamp(max(refrA, 0.22) + hairline * 0.45 + rimBand * 0.18 + shadowA * 0.1, 0.28, 1.0), 1.0, frostAmt);

  // Exact Porter-Duff straight-alpha compositing: lens OVER (shadow OVER back)
  float cov = mask * lensAlpha;
  float compA = cov + outA * (1.0 - cov);
  vec3 compRgb = compA > 1e-4
    ? (finalLensRgb * cov + outRgb * outA * (1.0 - cov)) / compA
    : vec3(0.0);
  fragColor = vec4(clamp(compRgb, 0.0, 1.0), clamp(compA, 0.0, 1.0));
}
`

class SharedWebGLControlsRenderer {
  private canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private vao: WebGLVertexArrayObject | null = null
  private texture: WebGLTexture | null = null
  private uniforms: Record<string, WebGLUniformLocation | null> = {}
  private available = false
  private initialized = false
  private lastW = 0
  private lastH = 0

  constructor() {
    this.canvas = document.createElement('canvas')
  }

  isSupported(): boolean {
    if (this.initialized) return this.available
    this.initialized = true
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return false
    }
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'default',
      })
      if (!gl) return false

      const vs = this.compile(gl, gl.VERTEX_SHADER, VERT_SRC)
      const fs = this.compile(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
      if (!vs || !fs) return false

      const prog = gl.createProgram()
      if (!prog) return false
      gl.attachShader(prog, vs)
      gl.attachShader(prog, fs)
      gl.linkProgram(prog)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog)
        return false
      }

      const vao = gl.createVertexArray()
      const tex = gl.createTexture()
      if (!vao || !tex) return false

      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        gl.LINEAR_MIPMAP_LINEAR,
      )
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

      const names = [
        'uBack',
        'uRes',
        'uCenter',
        'uHalfSize',
        'uGeom',
        'uOptics',
        'uBlur',
        'uLight',
        'uToneA',
        'uToneB',
        'uFrostRgb',
      ]
      for (const name of names) {
        this.uniforms[name] = gl.getUniformLocation(prog, name)
      }

      this.canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault()
        this.available = false
      })
      this.canvas.addEventListener('webglcontextrestored', () => {
        this.initialized = false
        this.isSupported()
      })

      this.gl = gl
      this.program = prog
      this.vao = vao
      this.texture = tex
      this.available = true
      return true
    } catch {
      this.available = false
      return false
    }
  }

  private compile(
    gl: WebGL2RenderingContext,
    type: number,
    src: string,
  ): WebGLShader | null {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader)
      return null
    }
    return shader
  }

  /**
   * Renders one WebGL2 Liquid Glass lens frame over `backdropCanvas` and blits
   * it onto `targetCanvas`. Returns `true` if WebGL2 rendered successfully.
   */
  render(
    targetCanvas: HTMLCanvasElement,
    backdropCanvas: HTMLCanvasElement,
    params: LensRenderParams,
  ): boolean {
    if (!this.isSupported() || !this.gl || !this.program || !this.vao || !this.texture) {
      return false
    }
    const gl = this.gl
    const dpr = Math.max(1, Math.min(2, params.dpr))
    const pw = Math.max(2, Math.round(params.canvasWidth * dpr))
    const ph = Math.max(2, Math.round(params.canvasHeight * dpr))

    if (this.lastW !== pw || this.lastH !== ph) {
      this.canvas.width = pw
      this.canvas.height = ph
      this.lastW = pw
      this.lastH = ph
    }

    if (targetCanvas.width !== pw || targetCanvas.height !== ph) {
      targetCanvas.width = pw
      targetCanvas.height = ph
    }

    const tokens = params.isDark ? CONTROL_TOKENS.dark : CONTROL_TOKENS.light

    gl.viewport(0, 0, pw, ph)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.texture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      backdropCanvas,
    )
    gl.generateMipmap(gl.TEXTURE_2D)

    gl.uniform1i(this.uniforms.uBack, 0)
    gl.uniform2f(this.uniforms.uRes, params.canvasWidth, params.canvasHeight)
    gl.uniform2f(this.uniforms.uCenter, params.cx, params.cy)
    gl.uniform2f(
      this.uniforms.uHalfSize,
      params.lensWidth * 0.5,
      params.lensHeight * 0.5,
    )
    gl.uniform4f(
      this.uniforms.uGeom,
      params.radius,
      params.squircle,
      params.bezel,
      params.refraction,
    )
    gl.uniform4f(
      this.uniforms.uOptics,
      params.dispersion,
      params.magnify,
      params.frost,
      params.pressGlow,
    )
    gl.uniform4f(
      this.uniforms.uBlur,
      params.blurCenter,
      params.blurEdge,
      tokens.blurShift,
      dpr,
    )
    gl.uniform4f(
      this.uniforms.uLight,
      params.lightX,
      params.lightY,
      params.lightMix,
      params.isDark ? 1 : 0,
    )
    gl.uniform4f(
      this.uniforms.uToneA,
      tokens.rim,
      tokens.inner,
      tokens.topRefl,
      tokens.caustic,
    )
    gl.uniform4f(
      this.uniforms.uToneB,
      tokens.shadowOpacity,
      tokens.shadowSoft,
      tokens.shadowOffsetY,
      0,
    )
    gl.uniform3f(
      this.uniforms.uFrostRgb,
      tokens.frostRgb[0],
      tokens.frostRgb[1],
      tokens.frostRgb[2],
    )

    gl.drawArrays(gl.TRIANGLES, 0, 3)

    const ctx2d = targetCanvas.getContext('2d')
    if (!ctx2d) return false
    ctx2d.clearRect(0, 0, pw, ph)
    ctx2d.drawImage(this.canvas, 0, 0, pw, ph)
    return true
  }
}

let sharedRenderer: SharedWebGLControlsRenderer | null = null

export function getSharedWebGLControlsRenderer(): SharedWebGLControlsRenderer | null {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null
  }
  if (!sharedRenderer) {
    sharedRenderer = new SharedWebGLControlsRenderer()
  }
  return sharedRenderer.isSupported() ? sharedRenderer : null
}

/**
 * Helper to draw a crisp rounded-capsule track onto a 2D canvas.
 */
export function drawCapsule(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.arcTo(x + w, y, x + w, y + h, rr)
  ctx.arcTo(x + w, y + h, x, y + h, rr)
  ctx.arcTo(x, y + h, x, y, rr)
  ctx.arcTo(x, y, x + w, y, rr)
  ctx.closePath()
}
