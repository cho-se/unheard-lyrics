import { STORAGE_SHADER_KEY, getThumbUrl } from "./config.js?v=20261228c";

const INTERNAL_RES = 160;
const POT_TEX_SIZE = 64;

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  v_uv.y = 1.0 - v_uv.y;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Vivid Aeri / Better Lyrics counter-rotating fluid mesh shader (GLSL ES 1.00, mobile safe)
const FRAGMENT_SHADER_SRC = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_time;

vec2 rot2d(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(p.x * c - p.y * s, p.x * s + p.y * c);
}

void main() {
  vec2 p = v_uv - 0.5;
  float t = u_time;

  // Fluid domain warp
  vec2 warp = vec2(
    sin(p.y * 3.4 + t * 0.85) + cos(p.x * 2.7 - t * 0.65),
    cos(p.x * 3.2 + t * 0.75) + sin(p.y * 2.9 + t * 0.92)
  ) * 0.16;

  // Counter-rotating organic UV layers
  vec2 uvA = clamp(rot2d(p * 0.78 + warp, t * 0.36) + 0.5, 0.04, 0.96);
  vec2 uvB = clamp(rot2d(p * 0.82 - warp * 0.9, -t * 0.44) + 0.5, 0.04, 0.96);
  vec2 uvC = clamp(
    rot2d(p * 0.55, sin(t * 0.28) * 1.3) +
    0.5 +
    vec2(sin(t * 0.52), cos(t * 0.47)) * 0.22,
    0.05,
    0.95
  );
  vec2 uvD = clamp(0.5 - p * 0.65 + warp * 0.75, 0.04, 0.96);

  vec3 cA = texture2D(u_tex, uvA).rgb;
  vec3 cB = texture2D(u_tex, uvB).rgb;
  vec3 cC = texture2D(u_tex, uvC).rgb;
  vec3 cD = texture2D(u_tex, uvD).rgb;

  float m1 = 0.5 + 0.5 * sin(p.x * 3.0 + p.y * 2.0 + t * 0.9);
  float m2 = 0.5 + 0.5 * cos(p.y * 3.2 - p.x * 1.8 - t * 0.75);
  vec3 col = mix(mix(cA, cB, m1), mix(cC, cD, m2), 0.48);

  // Boost chromatic vibrance & keep deep rich glow
  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(luma), col, 1.55);
  col = clamp(col, 0.0, 1.0);

  // Prevent pure black dead zones while keeping ceiling comfortable behind white text
  col = mix(vec3(0.06, 0.06, 0.08), col, 0.92);
  gl_FragColor = vec4(col, 1.0);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/**
 * Draws any NPOT thumbnail (e.g. 320x180 YouTube mqdefault) into a Power-of-Two 64x64
 * offscreen canvas, cropping letterbox bars and boosting saturation & contrast so WebGL1
 * on mobile/desktop never fails NPOT validation and always displays rich colors.
 */
function preparePot64Canvas(img, potCanvas) {
  const ctx = potCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  const iw = img.naturalWidth || img.width || 320;
  const ih = img.naturalHeight || img.height || 180;
  // Crop top/bottom 14% black bars common on 4:3 YouTube thumbnails
  const sy = Math.floor(ih * 0.14);
  const sh = Math.max(1, Math.floor(ih * 0.72));

  ctx.clearRect(0, 0, POT_TEX_SIZE, POT_TEX_SIZE);
  ctx.drawImage(img, 0, sy, iw, sh, 0, 0, POT_TEX_SIZE, POT_TEX_SIZE);

  try {
    const imgData = ctx.getImageData(0, 0, POT_TEX_SIZE, POT_TEX_SIZE);
    const d = imgData.data;
    let totalLuma = 0;

    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] / 255;
      let g = d[i + 1] / 255;
      let b = d[i + 2] / 255;

      // Contrast boost around 0.45 midpoint
      r = (r - 0.45) * 1.18 + 0.48;
      g = (g - 0.45) * 1.18 + 0.48;
      b = (b - 0.45) * 1.18 + 0.48;

      // Saturation boost (1.42x)
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      r = lum + (r - lum) * 1.42;
      g = lum + (g - lum) * 1.42;
      b = lum + (b - lum) * 1.42;

      r = Math.min(1, Math.max(0, r));
      g = Math.min(1, Math.max(0, g));
      b = Math.min(1, Math.max(0, b));

      totalLuma += 0.299 * r + 0.587 * g + 0.114 * b;

      d[i] = Math.round(r * 255);
      d[i + 1] = Math.round(g * 255);
      d[i + 2] = Math.round(b * 255);
      d[i + 3] = 255;
    }

    // If cover is almost completely pitch black, inject subtle slate/indigo ambient floor
    const avgLuma = totalLuma / (POT_TEX_SIZE * POT_TEX_SIZE);
    if (avgLuma < 0.09) {
      for (let i = 0; i < d.length; i += 4) {
        const px = (i / 4) % POT_TEX_SIZE;
        const py = Math.floor(i / 4 / POT_TEX_SIZE);
        d[i] = Math.min(255, d[i] + 38 + Math.round((px / POT_TEX_SIZE) * 44));
        d[i + 1] = Math.min(255, d[i + 1] + 34 + Math.round((py / POT_TEX_SIZE) * 36));
        d[i + 2] = Math.min(255, d[i + 2] + 52);
      }
    }

    ctx.putImageData(imgData, 0, 0);
  } catch {
    // If canvas pixel read is blocked for any reason, raw drawImage still succeeded
  }

  return potCanvas;
}

export class AmbientShaderController {
  constructor() {
    this.stage = null;
    this.canvas = null;
    this.fallbackEl = null;
    this.fallbackLayers = [];
    this.potCanvas = document.createElement("canvas");
    this.potCanvas.width = POT_TEX_SIZE;
    this.potCanvas.height = POT_TEX_SIZE;

    this.gl = null;
    this.program = null;
    this.texture = null;
    this.uTimeLoc = null;

    this.webglReady = false;
    this.hasTexture = false;
    this.usingFallback = false;
    this.viewerActive = false;
    this.currentTrackId = null;
    this.rafId = 0;
    this.startTime = performance.now();

    const saved = localStorage.getItem(STORAGE_SHADER_KEY);
    // Default to ON so user always sees live ambient blur unless they manually turned it OFF
    this.enabled = saved ? saved === "on" : true;
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  init() {
    this.stage = document.getElementById("ambient-stage");
    this.canvas = document.getElementById("ambient-gl-canvas");
    this.fallbackEl = document.getElementById("ambient-css-fallback");
    this.fallbackLayers = this.fallbackEl
      ? Array.from(this.fallbackEl.querySelectorAll(".ambient-blob"))
      : [];

    if (this.canvas) {
      this.canvas.width = INTERNAL_RES;
      this.canvas.height = INTERNAL_RES;

      this.canvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        this.stopLoop();
        this.webglReady = false;
        this.activateCssFallback();
      });

      this.canvas.addEventListener("webglcontextrestored", () => {
        this.setupWebGL();
        if (this.currentTrackId && this.enabled) {
          this.loadTrackCover(this.currentTrackId);
        }
      });

      this.setupWebGL();
    }

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.stopLoop();
      } else {
        this.syncLoop();
      }
    });

    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    mq.addEventListener?.("change", (e) => {
      this.reducedMotion = e.matches;
      this.syncLoop();
    });
  }

  setupWebGL() {
    try {
      const gl =
        this.canvas.getContext("webgl", {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: true,
          powerPreference: "low-power",
        }) || this.canvas.getContext("experimental-webgl");

      if (!gl) {
        this.webglReady = false;
        return;
      }

      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vs || !fs) {
        this.webglReady = false;
        return;
      }

      const prog = gl.createProgram();
      if (!prog) return;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        this.webglReady = false;
        return;
      }

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        gl.STATIC_DRAW
      );

      gl.useProgram(prog);
      const posLoc = gl.getAttribLocation(prog, "a_pos");
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      // Initial warm 2x2 POT seed texture so canvas is never pitch black while cover loads
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        2,
        2,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([
          62, 48, 88, 255,
          36, 72, 96, 255,
          86, 44, 66, 255,
          44, 58, 92, 255,
        ])
      );

      this.gl = gl;
      this.program = prog;
      this.texture = tex;
      this.uTimeLoc = gl.getUniformLocation(prog, "u_time");
      this.webglReady = true;
      this.renderFrame(performance.now());
    } catch {
      this.webglReady = false;
    }
  }

  activateCssFallback() {
    this.usingFallback = true;
    if (this.canvas) this.canvas.hidden = true;
    if (this.fallbackEl) this.fallbackEl.hidden = false;
  }

  isEnabled() {
    return this.enabled;
  }

  setEnabled(nextEnabled) {
    this.enabled = Boolean(nextEnabled);
    localStorage.setItem(STORAGE_SHADER_KEY, this.enabled ? "on" : "off");
    this.updateStageVisibility();
    if (this.enabled && this.currentTrackId && !this.hasTexture) {
      this.loadTrackCover(this.currentTrackId);
    }
    this.syncLoop();
  }

  toggle() {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  setViewerActive(active, trackId = null) {
    this.viewerActive = Boolean(active);
    if (trackId && trackId !== this.currentTrackId) {
      this.currentTrackId = trackId;
      this.hasTexture = false;
      this.setCssFallbackCover(getThumbUrl(trackId));
      if (this.enabled) {
        this.loadTrackCover(trackId);
      }
    } else if (trackId && this.enabled && !this.hasTexture) {
      this.loadTrackCover(trackId);
    }
    this.updateStageVisibility();
    this.syncLoop();
  }

  setCssFallbackCover(thumbUrl) {
    this.fallbackLayers.forEach((layer) => {
      layer.style.backgroundImage = `url("${thumbUrl}")`;
    });
  }

  loadTrackCover(trackId) {
    const thumbUrl = getThumbUrl(trackId);
    this.setCssFallbackCover(thumbUrl);

    if (!this.webglReady || !this.gl) {
      this.activateCssFallback();
      return;
    }

    // Show 3-layer CSS ambient fallback immediately while image downloads
    if (!this.hasTexture && this.fallbackEl) {
      this.fallbackEl.hidden = false;
    }

    const img = new Image();
    // MUST assign crossOrigin BEFORE src so browser requests CORS headers cleanly
    img.crossOrigin = "anonymous";

    img.onload = () => {
      if (trackId !== this.currentTrackId) return;
      if (!this.webglReady || !this.gl) {
        this.activateCssFallback();
        return;
      }

      try {
        const pot = preparePot64Canvas(img, this.potCanvas);
        const source = pot || img;
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);

        this.hasTexture = true;
        this.usingFallback = false;
        if (this.canvas) this.canvas.hidden = false;
        if (this.fallbackEl) this.fallbackEl.hidden = true;
        this.renderFrame(performance.now());
        this.syncLoop();
      } catch {
        this.activateCssFallback();
      }
    };

    img.onerror = () => {
      if (trackId !== this.currentTrackId) return;
      this.activateCssFallback();
    };

    img.src = thumbUrl;
  }

  updateStageVisibility() {
    if (!this.stage) return;
    const show = this.viewerActive && this.enabled;
    this.stage.classList.toggle("is-visible", show);
    document.body.classList.toggle("ambient-active", show);
  }

  renderFrame(now) {
    if (!this.webglReady || !this.gl || !this.program) return;
    const gl = this.gl;
    gl.viewport(0, 0, INTERNAL_RES, INTERNAL_RES);
    gl.useProgram(this.program);
    const speed = this.reducedMotion ? 0.15 : 1.0;
    const elapsed = (now - this.startTime) * 0.001 * speed;
    gl.uniform1f(this.uTimeLoc, elapsed);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  syncLoop() {
    const shouldRunWebGL =
      this.viewerActive &&
      this.enabled &&
      this.webglReady &&
      !this.usingFallback &&
      !document.hidden;

    if (!shouldRunWebGL) {
      this.stopLoop();
      return;
    }

    // Respect prefers-reduced-motion by rendering a calm frame without hammering motion,
    // while keeping manual Shader: ON/OFF 100% functional
    if (this.reducedMotion) {
      this.stopLoop();
      this.renderFrame(performance.now());
      return;
    }

    if (this.rafId) return;

    const tick = (now) => {
      this.rafId = 0;
      if (
        !this.viewerActive ||
        !this.enabled ||
        this.usingFallback ||
        this.reducedMotion ||
        document.hidden
      ) {
        return;
      }
      this.renderFrame(now);
      this.rafId = requestAnimationFrame(tick);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }
}
