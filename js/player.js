import { API_BASE_URL, getThumbUrl } from "./config.js?v=20261228c";

let ytApiPromise = null;

function ensureYouTubeIframeApi() {
  if (window.YT && typeof window.YT.Player === "function") {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevCallback === "function") prevCallback();
      resolve(window.YT);
    };

    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!existing) {
      const tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      tag.async = true;
      tag.onerror = () => reject(new Error("yt_api_load_failed"));
      document.head.appendChild(tag);
    }
  });

  return ytApiPromise;
}

function pickBestDirectStream(candidates) {
  let best = null;
  let bestScore = -1;
  for (const c of candidates) {
    if (!c.url || !/^https?:\/\//i.test(c.url)) continue;
    const m = (c.mimeType || "").toLowerCase();
    let score = 0;
    if (m.includes("audio/mp4") || m.includes("m4a")) score += 1000;
    else if (m.includes("audio/webm") || m.includes("opus")) score += 500;
    else if (m.startsWith("audio/")) score += 100;
    else continue;

    const kbps = c.bitrate > 1000 ? c.bitrate / 1000 : c.bitrate;
    if (kbps >= 115 && kbps <= 175) score += 300 - Math.abs(144 - kbps);
    else if (kbps > 175) score += 220;
    else score += kbps;

    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

async function fetchJsonWithTimeout(url, ms) {
  const ac = new AbortController();
  const id = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(id);
  }
}

/**
 * Last-resort fast (2000ms) direct browser CORS fallback to 2 public instances
 * when the Worker returns 503 (e.g. datacenter IP rate-limited).
 */
async function resolveDirectBrowserFallback(trackId) {
  const invDirect = async () => {
    const base = "https://yt.chocolatemoo53.com";
    const data = await fetchJsonWithTimeout(
      `${base}/api/v1/videos/${encodeURIComponent(trackId)}?fields=adaptiveFormats,lengthSeconds`,
      2000
    );
    const list = (Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [])
      .filter((f) => f && typeof f.type === "string" && f.type.toLowerCase().startsWith("audio/") && f.url)
      .map((f) => ({
        url: f.url.startsWith("/") ? `${base}${f.url}` : f.url,
        mimeType: f.type,
        bitrate: Number(f.bitrate || 0),
        duration: Number(data.lengthSeconds || 0),
        source: "browser:invidious",
      }));
    const best = pickBestDirectStream(list);
    if (!best) throw new Error("no_inv_stream");
    return best;
  };

  const pipedDirect = async () => {
    const base = "https://api.piped.private.coffee";
    const data = await fetchJsonWithTimeout(
      `${base}/streams/${encodeURIComponent(trackId)}`,
      2000
    );
    const list = (Array.isArray(data.audioStreams) ? data.audioStreams : [])
      .filter((s) => s && !s.videoOnly && s.url && String(s.mimeType || "").toLowerCase().startsWith("audio/"))
      .map((s) => ({
        url: s.url,
        mimeType: s.mimeType,
        bitrate: Number(s.bitrate || 0),
        duration: Number(data.duration || 0),
        source: "browser:piped",
      }));
    const best = pickBestDirectStream(list);
    if (!best) throw new Error("no_piped_stream");
    return best;
  };

  try {
    return await Promise.any([invDirect(), pipedDirect()]);
  } catch {
    return null;
  }
}

/**
 * Unified Hybrid Audio Controller:
 *  Mode 1 ("native"):  Ad-free native <audio> resolved via Worker /api/audio/:trackId (+ 2s browser CORS fallback)
 *  Mode 2 ("local"):   0-ad, 0-latency local audio file via URL.createObjectURL
 *  Mode 3 ("youtube"): Automatic YouTube IFrame Player fallback if Mode 1 fails
 *
 * Exposes: load(trackId, meta), play(), pause(), toggle(), seekTo(s),
 *          getCurrentTime(), getDuration(), isPlaying(), setVolume(v)
 */
export class HybridAudioPlayer {
  constructor({ mountId, fallbackId, onTimeUpdate, onStateChange }) {
    this.mountId = mountId;
    this.fallbackId = fallbackId;
    this.onTimeUpdate = onTimeUpdate;
    this.onStateChange = onStateChange;

    // Mode: "idle" | "loading" | "native" | "local" | "youtube"
    this.mode = "idle";
    this.trackId = null;
    this.meta = { title: "", artist: "", thumbUrl: "" };
    this.loadGeneration = 0;
    this.localObjectUrl = null;
    this.localFileName = "";
    this.volume = 1;
    this.muted = false;
    this.nativeDurationHint = 0;

    // Native <audio> element
    this.audio = new Audio();
    this.audio.preload = "metadata";
    this.audio.volume = this.volume;

    // YouTube IFrame state
    this.ytPlayer = null;
    this.ytReady = false;
    this.ytPlaying = false;
    this.ytPendingSeek = null;
    this.ytAnchorMediaTime = 0;
    this.ytAnchorPerfNow = 0;
    this.ytRate = 1;
    this.ytLastRawTime = -1;
    this.ytLastPollAt = 0;

    // 60fps RAF loop
    this.rafId = 0;

    this.bindNativeAudioEvents();
    this.setupMediaSessionHandlers();

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.stopRaf();
      } else if (this.isPlaying()) {
        if (this.mode === "youtube") {
          this.syncYtAnchor(performance.now(), true);
        }
        this.startRaf();
      }
    });
  }

  bindNativeAudioEvents() {
    this.audio.addEventListener("loadedmetadata", () => {
      this.emitState();
      this.updateMediaSessionPosition();
    });

    this.audio.addEventListener("durationchange", () => {
      this.emitState();
    });

    this.audio.addEventListener("play", () => {
      this.emitState();
      this.updateMediaSessionPlaybackState("playing");
      this.startRaf();
    });

    this.audio.addEventListener("pause", () => {
      this.stopRaf();
      this.emitState();
      this.updateMediaSessionPlaybackState("paused");
      this.emitTime(this.getCurrentTime());
    });

    this.audio.addEventListener("ended", () => {
      this.stopRaf();
      this.emitState();
      this.updateMediaSessionPlaybackState("paused");
    });

    this.audio.addEventListener("waiting", () => {
      this.emitState({ buffering: true });
    });

    this.audio.addEventListener("canplay", () => {
      this.emitState({ buffering: false });
    });

    this.audio.addEventListener("error", () => {
      // If Mode 1 (<audio> from remote URL) fails (e.g. IP-locked or expired), automatically fall back to Mode 3 (YouTube)
      if (this.mode === "native" && this.trackId) {
        this.activateYouTubeFallback(this.trackId, this.loadGeneration);
      }
    });
  }

  setupMediaSessionHandlers() {
    if (!("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action, fn) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        // Action not supported in this browser
      }
    };
    safeSet("play", () => this.play());
    safeSet("pause", () => this.pause());
    safeSet("seekto", (details) => {
      if (details && typeof details.seekTime === "number") {
        this.seekTo(details.seekTime);
      }
    });
    safeSet("seekbackward", (details) => {
      const offset = details?.seekOffset || 10;
      this.seekTo(Math.max(0, this.getCurrentTime() - offset));
    });
    safeSet("seekforward", (details) => {
      const offset = details?.seekOffset || 10;
      this.seekTo(this.getCurrentTime() + offset);
    });
  }

  updateMediaSessionMetadata() {
    if (!("mediaSession" in navigator) || typeof window.MediaMetadata !== "function") return;
    try {
      const thumb = this.meta.thumbUrl || (this.trackId ? getThumbUrl(this.trackId) : "");
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.meta.title || "Unheard Lyrics",
        artist: this.meta.artist || "Unheard",
        album: "Unheard Lyrics",
        artwork: thumb
          ? [{ src: thumb, sizes: "320x180", type: "image/jpeg" }]
          : [],
      });
    } catch {
      // Ignore MediaMetadata errors
    }
  }

  updateMediaSessionPlaybackState(state) {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {}
  }

  updateMediaSessionPosition() {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") {
      return;
    }
    const dur = this.getDuration();
    const pos = this.getCurrentTime();
    if (dur > 0 && Number.isFinite(dur) && pos >= 0 && pos <= dur) {
      try {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: 1,
          position: pos,
        });
      } catch {}
    }
  }

  revokeLocalUrl() {
    if (this.localObjectUrl) {
      URL.revokeObjectURL(this.localObjectUrl);
      this.localObjectUrl = null;
      this.localFileName = "";
    }
  }

  stopNativeAudio() {
    try {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    } catch {}
  }

  pauseYouTube() {
    this.ytPlaying = false;
    if (this.ytPlayer && this.ytReady && typeof this.ytPlayer.pauseVideo === "function") {
      try {
        this.ytPlayer.pauseVideo();
      } catch {}
    }
  }

  destroyYouTube() {
    this.ytPlaying = false;
    this.ytReady = false;
    if (this.ytPlayer && typeof this.ytPlayer.destroy === "function") {
      try {
        this.ytPlayer.destroy();
      } catch {}
    }
    this.ytPlayer = null;
  }

  /**
   * Loads a track starting with Mode 1 (Ad-free native <audio>), falling back to Mode 3 (YouTube IFrame) if unavailable.
   */
  async load(trackId, meta = {}) {
    const gen = ++this.loadGeneration;
    this.stopRaf();
    this.stopNativeAudio();
    this.revokeLocalUrl();
    this.pauseYouTube();

    this.trackId = trackId;
    this.meta = {
      title: meta.title || "",
      artist: meta.artist || "",
      thumbUrl: meta.thumbUrl || getThumbUrl(trackId),
    };
    this.nativeDurationHint = 0;
    this.mode = "loading";
    this.setYtFallbackVisible(false, trackId);
    this.updateMediaSessionMetadata();
    this.emitState({ buffering: true });

    // Step 1: Query Cloudflare Worker /api/audio/:trackId
    let resolved = null;
    try {
      const data = await fetchJsonWithTimeout(
        `${API_BASE_URL}/api/audio/${encodeURIComponent(trackId)}`,
        5800
      );
      if (data && data.url) {
        resolved = data;
      }
    } catch {
      resolved = null;
    }

    if (gen !== this.loadGeneration) return;

    // Step 2: If Worker returned 503 or failed, try fast 2000ms browser CORS fallback
    if (!resolved) {
      resolved = await resolveDirectBrowserFallback(trackId);
    }

    if (gen !== this.loadGeneration) return;

    if (resolved && resolved.url) {
      this.mode = "native";
      this.nativeDurationHint = Number(resolved.duration || 0);
      this.audio.src = resolved.url;
      this.audio.volume = this.muted ? 0 : this.volume;
      this.audio.load();
      this.emitState({ buffering: false });
      return;
    }

    // Step 3: Automatic fallback to YouTube IFrame (Mode 3)
    await this.activateYouTubeFallback(trackId, gen);
  }

  /**
   * Mode 2: Local audio file (0 ads, 0 latency). Takes immediate control of playback and LRC sync.
   */
  loadLocalFile(file) {
    if (!file) return;
    this.loadGeneration++;
    this.stopRaf();
    this.pauseYouTube();
    this.stopNativeAudio();
    this.revokeLocalUrl();

    this.localObjectUrl = URL.createObjectURL(file);
    this.localFileName = file.name || "";
    this.nativeDurationHint = 0;
    this.mode = "local";

    this.audio.src = this.localObjectUrl;
    this.audio.volume = this.muted ? 0 : this.volume;
    this.audio.load();
    this.updateMediaSessionMetadata();
    this.emitState({ buffering: false });

    const playPromise = this.audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {});
    }
  }

  async retryAdFree() {
    if (!this.trackId) return;
    await this.load(this.trackId, this.meta);
  }

  async activateYouTubeFallback(trackId, gen) {
    if (gen !== this.loadGeneration) return;
    this.stopRaf();
    this.stopNativeAudio();
    this.mode = "youtube";
    this.ytPlaying = false;
    this.ytAnchorMediaTime = 0;
    this.ytLastRawTime = -1;
    this.setYtFallbackVisible(false, trackId);
    this.emitState({ buffering: false });

    try {
      const YT = await ensureYouTubeIframeApi();
      if (gen !== this.loadGeneration || this.mode !== "youtube") return;

      if (this.ytPlayer && this.ytReady && typeof this.ytPlayer.cueVideoById === "function") {
        this.ytPlayer.cueVideoById({ videoId: trackId, startSeconds: 0 });
        return;
      }

      this.destroyYouTube();

      const host = document.getElementById(this.mountId);
      if (!host) return;
      host.replaceChildren();
      const inner = document.createElement("div");
      inner.id = `${this.mountId}-inner`;
      host.appendChild(inner);

      this.ytPlayer = new YT.Player(inner.id, {
        width: "100%",
        height: "100%",
        videoId: trackId,
        playerVars: {
          autoplay: 0,
          playsinline: 1,
          rel: 0,
          modestbranding: 1,
          iv_load_policy: 3,
          origin: window.location.origin,
        },
        events: {
          onReady: () => {
            this.ytReady = true;
            if (typeof this.ytPlayer.setVolume === "function") {
              this.ytPlayer.setVolume(Math.round(this.volume * 100));
            }
            if (this.ytPendingSeek !== null) {
              const s = this.ytPendingSeek;
              this.ytPendingSeek = null;
              this.seekTo(s);
            }
          },
          onStateChange: (ev) => {
            if (this.mode !== "youtube") return;
            if (ev.data === YT.PlayerState.PLAYING) {
              this.ytPlaying = true;
              this.syncYtAnchor(performance.now(), true);
              this.updateMediaSessionPlaybackState("playing");
              this.startRaf();
            } else {
              this.ytPlaying = false;
              this.stopRaf();
              this.syncYtAnchor(performance.now(), true);
              this.updateMediaSessionPlaybackState("paused");
              this.emitTime(this.ytAnchorMediaTime);
            }
            this.emitState();
          },
          onPlaybackRateChange: () => {
            this.syncYtAnchor(performance.now(), true);
          },
          onError: () => {
            this.ytPlaying = false;
            this.stopRaf();
            this.setYtFallbackVisible(true, this.trackId);
          },
        },
      });
    } catch {
      this.setYtFallbackVisible(true, trackId);
    }
  }

  syncYtAnchor(now, force = false) {
    if (!this.ytPlayer || !this.ytReady || typeof this.ytPlayer.getCurrentTime !== "function") {
      return;
    }
    if (!force && now - this.ytLastPollAt < 180) return;
    this.ytLastPollAt = now;
    try {
      const raw = this.ytPlayer.getCurrentTime();
      if (typeof raw !== "number" || Number.isNaN(raw)) return;
      if (typeof this.ytPlayer.getPlaybackRate === "function") {
        this.ytRate = this.ytPlayer.getPlaybackRate() || 1;
      }
      const est = this.ytAnchorMediaTime + ((now - this.ytAnchorPerfNow) / 1000) * this.ytRate;
      if (force || raw !== this.ytLastRawTime || Math.abs(est - raw) > 0.14) {
        this.ytLastRawTime = raw;
        this.ytAnchorMediaTime = raw;
        this.ytAnchorPerfNow = now;
      }
    } catch {}
  }

  /* ========================================================================
     UNIFIED PUBLIC PLAYBACK API
     ======================================================================== */

  play() {
    if (this.mode === "native" || this.mode === "local") {
      const p = this.audio.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          if (this.mode === "native" && this.trackId) {
            this.activateYouTubeFallback(this.trackId, this.loadGeneration);
          }
        });
      }
      return;
    }
    if (this.mode === "youtube" && this.ytPlayer && this.ytReady) {
      try {
        this.ytPlayer.playVideo();
      } catch {}
    }
  }

  pause() {
    this.stopRaf();
    if (this.mode === "native" || this.mode === "local") {
      this.audio.pause();
      return;
    }
    if (this.mode === "youtube") {
      this.pauseYouTube();
      this.emitState();
    }
  }

  toggle() {
    if (this.isPlaying()) this.pause();
    else this.play();
  }

  seekTo(seconds) {
    const target = Math.max(0, Number(seconds) || 0);
    if (this.mode === "native" || this.mode === "local") {
      try {
        this.audio.currentTime = target;
      } catch {}
      this.emitTime(target);
      this.updateMediaSessionPosition();
      if (this.audio.paused) {
        this.play();
      }
      return;
    }

    if (this.mode === "youtube") {
      const now = performance.now();
      this.ytAnchorMediaTime = target;
      this.ytAnchorPerfNow = now;
      this.ytLastRawTime = target;
      this.emitTime(target);

      if (!this.ytPlayer || !this.ytReady || typeof this.ytPlayer.seekTo !== "function") {
        this.ytPendingSeek = target;
        return;
      }
      try {
        this.ytPlayer.seekTo(target, true);
        if (typeof this.ytPlayer.playVideo === "function") {
          this.ytPlayer.playVideo();
        }
      } catch {}
    }
  }

  getCurrentTime() {
    if (this.mode === "native" || this.mode === "local") {
      return Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
    }
    if (this.mode === "youtube") {
      const now = performance.now();
      this.syncYtAnchor(now, false);
      if (!this.ytPlaying) return this.ytAnchorMediaTime;
      return Math.max(
        0,
        this.ytAnchorMediaTime + ((now - this.ytAnchorPerfNow) / 1000) * this.ytRate
      );
    }
    return 0;
  }

  getDuration() {
    if (this.mode === "native" || this.mode === "local") {
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        return this.audio.duration;
      }
      return this.nativeDurationHint || 0;
    }
    if (this.mode === "youtube" && this.ytPlayer && this.ytReady) {
      try {
        return Number(this.ytPlayer.getDuration?.() || 0);
      } catch {}
    }
    return 0;
  }

  isPlaying() {
    if (this.mode === "native" || this.mode === "local") {
      return !this.audio.paused && !this.audio.ended;
    }
    if (this.mode === "youtube") {
      return this.ytPlaying;
    }
    return false;
  }

  setVolume(v) {
    const clamped = Math.min(1, Math.max(0, Number(v)));
    this.volume = clamped;
    this.muted = clamped === 0;
    this.audio.volume = clamped;
    this.audio.muted = this.muted;
    if (this.ytPlayer && this.ytReady && typeof this.ytPlayer.setVolume === "function") {
      try {
        this.ytPlayer.setVolume(Math.round(clamped * 100));
      } catch {}
    }
    this.emitState();
  }

  toggleMute() {
    this.muted = !this.muted;
    this.audio.muted = this.muted;
    if (!this.muted && this.volume === 0) {
      this.volume = 0.8;
      this.audio.volume = 0.8;
    }
    this.emitState();
  }

  getMode() {
    return this.mode;
  }

  /* ========================================================================
     60FPS RAF SYNC LOOP
     ======================================================================== */

  startRaf() {
    if (this.rafId || document.hidden) return;
    const tick = () => {
      this.rafId = 0;
      if (!this.isPlaying() || document.hidden) return;
      this.emitTime(this.getCurrentTime());
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopRaf() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  emitTime(sec) {
    if (typeof this.onTimeUpdate === "function") {
      this.onTimeUpdate(sec, this.getDuration());
    }
  }

  emitState(extra = {}) {
    if (typeof this.onStateChange === "function") {
      this.onStateChange({
        mode: this.mode,
        playing: this.isPlaying(),
        currentTime: this.getCurrentTime(),
        duration: this.getDuration(),
        volume: this.muted ? 0 : this.volume,
        muted: this.muted,
        localFileName: this.localFileName,
        buffering: Boolean(extra.buffering),
      });
    }
  }

  setYtFallbackVisible(visible, trackId) {
    const mount = document.getElementById(this.mountId);
    const fallback = document.getElementById(this.fallbackId);
    if (mount) mount.hidden = visible;
    if (fallback) {
      fallback.hidden = !visible;
      if (trackId) {
        const ytmLink = document.getElementById("yt-fallback-ytm");
        const ytLink = document.getElementById("yt-fallback-yt");
        if (ytmLink) ytmLink.href = `https://music.youtube.com/watch?v=${encodeURIComponent(trackId)}`;
        if (ytLink) ytLink.href = `https://www.youtube.com/watch?v=${encodeURIComponent(trackId)}`;
      }
    }
  }

  destroy() {
    this.loadGeneration++;
    this.stopRaf();
    this.stopNativeAudio();
    this.revokeLocalUrl();
    this.destroyYouTube();
    this.mode = "idle";
  }
}
