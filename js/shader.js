import { STORAGE_SHADER_KEY, getThumbUrl } from "./config.js?v=20261227a";

const VERTEX_SHADER_SRC = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  v_uv.y = 1.0 - v_uv.y;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Low-res (128x128) Aeri / Better Lyrics style organic fluid blur shader
const FRAGMENT_SHADER_SRC = `
precision mediump float;
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_time;

vec2 cropThumb(vec2 uv) {
  vec2 c = clamp(uv, 0.02, 0.98);
  // Crop out 4:3 letterbox bars common on YouTube mqdefault thumbnails
  c.y = mix(0.16, 0.84, c.y);
  return c;
}

void main() {
  vec2 p = v_uv - 0.5;
  float t = u_time * 0.32;

  // Slow organic rotational swirl + multi-wave domain distortion
  float angle = sin(t * 0.55) * 0.35 + length(p) * 0.65;
  float ca = cos(angle);
  float sa = sin(angle);
  vec2 rp = mat2(ca, -sa, sa, ca) * p;

  vec2 wave1 = vec2(
    sin(rp.y * 3.1 + t * 1.15) + cos(rp.x * 2.4 - t * 0.85),
    cos(rp.x * 2.9 + t * 0.95) + sin(rp.y * 2.7 + t * 1.05)
  ) * 0.14;

  vec2 wave2 = vec2(
    cos(p.x * 4.2 - t * 1.35),
    sin(p.y * 3.8 + t * 1.2)
  ) * 0.09;

  vec2 uv1 = cropThumb(rp + 0.5 + wave1);
  vec2 uv2 = cropThumb(vec2(1.0 - (rp.x + 0.5), rp.y + 0.5) - wave1 * 0.8 + wave2);
  vec2 uv3 = cropThumb(p * 0.72 + 0.5 + wave2 * 1.3);
  vec2 uv4 = cropThumb(vec2(0.5) + vec2(sin(t * 0.7), cos(t * 0.6)) * 0.22);

  vec3 c1 = texture2D(u_tex, uv1).rgb;
  vec3 c2 = texture2D(u_tex, uv2).rgb;
  vec3 c3 = texture2D(u_tex, uv3).rgb;
  vec3 c4 = texture2D(u_tex, uv4).rgb;

  float blendA = 0.5 + 0.5 * sin(p.x * 2.6 + t);
  float blendB = 0.5 + 0.5 * cos(p.y * 2.6 - t * 0.8);
  vec3 col = mix(mix(c1, c2, blendA), mix(c3, c4, blendB), 0.46);

  // Boost chromatic vibrance while preventing harsh white blowout behind white lyrics
  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(luma), col, 1.48);
  col = clamp(col, 0.0, 1.0);

  // Gentle floor lift if cover is near-black, and soft ceiling clamp for readability
  col = col * 0.78 + vec3(0.03, 0.03, 0.035);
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

export class AmbientShaderController {
  constructor() {
    this.stage = null;
    this.canvas = null;
    this.fallbackEl = null;
    this.gl = null;
    this.program = null;
    this.texture = null;
    this.uTimeLoc = null;

    this.webglReady = false;
    this.hasTexture = false;
    this.viewerActive = false;
    this.currentTrackId = null;
    this.rafId = 0;
    this.startTime = performance.now();

    const saved = localStorage.getItem(STORAGE_SHADER_KEY);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.enabled = saved ? saved === "on" : !reduced;
    this.reducedMotion = reduced;
  }

  init() {
    this.stage = document.getElementById("ambient-stage");
    this.canvas = document.getElementById("ambient-gl-canvas");
    this.fallbackEl = document.getElementById("ambient-css-fallback");

    if (this.canvas) {
      this.canvas.width = 128;
      this.canvas.height = 128;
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
          preserveDrawingBuffer: false,
          powerPreference: "low-power",
        }) || this.canvas.getContext("experimental-webgl");

      if (!gl) return;

      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vs || !fs) return;

      const prog = gl.createProgram();
      if (!prog) return;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;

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
      // Initial 1x1 dark pixel
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([18, 18, 22, 255])
      );

      this.gl = gl;
      this.program = prog;
      this.texture = tex;
      this.uTimeLoc = gl.getUniformLocation(prog, "u_time");
      this.webglReady = true;
    } catch {
      this.webglReady = false;
    }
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
      if (this.enabled) {
        this.loadTrackCover(trackId);
      }
    }
    this.updateStageVisibility();
    this.syncLoop();
  }

  loadTrackCover(trackId) {
    const thumbUrl = getThumbUrl(trackId);

    // Always configure CSS fallback layer too
    if (this.fallbackEl) {
      this.fallbackEl.style.backgroundImage = `url("${thumbUrl}")`;
    }

    if (!this.webglReady || !this.gl) {
      if (this.fallbackEl) this.fallbackEl.hidden = false;
      if (this.canvas) this.canvas.hidden = true;
      return;
    }

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (trackId !== this.currentTrackId || !this.gl) return;
      try {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        this.hasTexture = true;
        if (this.canvas) this.canvas.hidden = false;
        if (this.fallbackEl) this.fallbackEl.hidden = true;
        this.renderFrame(performance.now());
        this.syncLoop();
      } catch {
        // Fallback smoothly to CSS blurred cover if WebGL texture upload fails
        if (this.canvas) this.canvas.hidden = true;
        if (this.fallbackEl) this.fallbackEl.hidden = false;
      }
    };
    img.onerror = () => {
      if (this.canvas) this.canvas.hidden = true;
      if (this.fallbackEl) this.fallbackEl.hidden = false;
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
    gl.viewport(0, 0, 128, 128);
    gl.useProgram(this.program);
    const elapsed = (now - this.startTime) * 0.001;
    gl.uniform1f(this.uTimeLoc, elapsed);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  syncLoop() {
    const shouldAnimate =
      this.viewerActive &&
      this.enabled &&
      this.webglReady &&
      this.hasTexture &&
      !this.reducedMotion &&
      !document.hidden;

    if (!shouldAnimate) {
      this.stopLoop();
      if (
        this.viewerActive &&
        this.enabled &&
        this.webglReady &&
        this.hasTexture &&
        this.reducedMotion
      ) {
        this.renderFrame(performance.now());
      }
      return;
    }

    if (this.rafId) return;

    const tick = (now) => {
      this.rafId = 0;
      if (
        !this.viewerActive ||
        !this.enabled ||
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
