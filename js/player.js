import { API_BASE_URL, getThumbUrl } from "./config.js?v=20261228d";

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

function scoreStreamCandidate(c) {
  if (!c || !c.url || !/^https?:\/\//i.test(c.url)) return -1;
  const m = (c.mimeType || "").toLowerCase();
  let score = 0;
  if (m.includes("audio/mp4") || m.includes("m4a")) score += 1000;
  else if (m.includes("audio/webm") || m.includes("opus")) score += 500;
  else if (m.startsWith("audio/")) score += 100;
  else return -1;

  const kbps = c.bitrate > 1000 ? c.bitrate / 1000 : c.bitrate;
  if (kbps >= 115 && kbps <= 175) score += 300 - Math.abs(144 - kbps);
  else if (kbps > 175) score += 220;
  else score += kbps;
  return score;
}

function rankDirectStreams(candidates) {
  return candidates
    .filter((c) => scoreStreamCandidate(c) >= 0)
    .sort((a, b) => scoreStreamCandidate(b) - scoreStreamCandidate(a));
}

function toInvidiousLocalStreamUrl(rawUrl, base) {
  if (!rawUrl) return "";
  try {
    const resolved = rawUrl.startsWith("/") ? new URL(rawUrl, base) : new URL(rawUrl);
    const baseUrl = new URL(base);
    if (resolved.hostname.endsWith("googlevideo.com") || resolved.hostname !== baseUrl.hostname) {
      const proxied = new URL(resolved.pathname + resolved.search, baseUrl.origin);
      proxied.searchParams.set("local", "true");
      return proxied.toString();
    }
    resolved.searchParams.set("local", "true");
    return resolved.toString();
  } catch {
    if (rawUrl.startsWith("/")) {
      const sep = rawUrl.includes("?") ? "&" : "?";
      return rawUrl.includes("local=true")
        ? `${base}${rawUrl}`
        : `${base}${rawUrl}${sep}local=true`;
    }
    return rawUrl;
  }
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
 * Resolves playable proxied audio stream URLs directly from the browser
 * (Invidious obligatorily with &local=true + Piped proxied audioStreams).
 */
async function resolveDirectBrowserStreams(trackId) {
  const invBases = ["https://yt.chocolatemoo53.com", "https://inv.nadeko.net"];
  const pipedBases = ["https://api.piped.private.coffee", "https://pipedapi.ducks.party"];

  const invTasks = invBases.map(async (base) => {
    const data = await fetchJsonWithTimeout(
      `${base}/api/v1/videos/${encodeURIComponent(trackId)}?local=true`,
      2600
    );
    const dur = Number(data.lengthSeconds || 0);
    const list = (Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [])
      .filter((f) => f && typeof f.type === "string" && f.type.toLowerCase().startsWith("audio/") && f.url)
      .map((f) => ({
        url: toInvidiousLocalStreamUrl(f.url, base),
        mimeType: f.type,
        bitrate: Number(f.bitrate || 0),
        duration: dur,
        source: `browser:invidious:${base}`,
      }));
    list.push({
      url: `${base}/latest_version?id=${encodeURIComponent(trackId)}&itag=140&local=true`,
      mimeType: "audio/mp4",
      bitrate: 128000,
      duration: dur,
      source: `browser:invidious:${base}`,
    });
    const ranked = rankDirectStreams(list);
    if (!ranked.length) throw new Error("no_inv_stream");
    return ranked;
  });

  const pipedTasks = pipedBases.map(async (base) => {
    const data = await fetchJsonWithTimeout(
      `${base}/streams/${encodeURIComponent(trackId)}`,
      2600
    );
    const dur = Number(data.duration || 0);
    const list = (Array.isArray(data.audioStreams) ? data.audioStreams : [])
      .filter((s) => s && !s.videoOnly && s.url && String(s.mimeType || "").toLowerCase().startsWith("audio/"))
      .map((s) => ({
        url: s.url,
        mimeType: s.mimeType,
        bitrate: Number(s.bitrate || 0),
        duration: dur,
        source: `browser:piped:${base}`,
      }));
    const ranked = rankDirectStreams(list);
    if (!ranked.length) throw new Error("no_piped_stream");
    return ranked;
  });

  const settled = await Promise.allSettled([...invTasks, ...pipedTasks]);
  const combined = [];
  for (const s of settled) {
    if (s.status === "fulfilled" && Array.isArray(s.value)) {
      combined.push(...s.value);
    }
  }
  return rankDirectStreams(combined);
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
    this.streamCandidates = [];
    this.streamIndex = 0;
    this.wantAutoPlayOnRecover = false;

    // Native <audio> element — MUST NOT set crossOrigin="anonymous" so proxied streams aren't CORS-blocked
    this.audio = new Audio();
    this.audio.removeAttribute("crossorigin");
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
      // Never drop to YouTube on transient waiting/stalled; just report buffering
      this.emitState({ buffering: true });
    });

    this.audio.addEventListener("stalled", () => {
      // Do not trigger fallback on stalled; wait for stream recovery or genuine error
      if (this.isPlaying()) {
        this.emitState({ buffering: true });
      }
    });

    this.audio.addEventListener("canplay", () => {
      this.emitState({ buffering: false });
    });

    this.audio.addEventListener("error", () => {
      // Only react to genuine media error when a remote stream src is actually set
      if (this.mode !== "native" || !this.trackId || !this.audio.getAttribute("src")) {
        return;
      }
      this.advanceStreamOrFallback(this.loadGeneration);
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
    this.streamCandidates = [];
    this.streamIndex = 0;
    this.wantAutoPlayOnRecover = false;
    this.mode = "loading";
    this.setYtFallbackVisible(false, trackId);
    this.updateMediaSessionMetadata();
    this.emitState({ buffering: true });

    // Query Cloudflare Worker /api/audio/:trackId AND browser direct &local=true resolvers in parallel
    const workerTask = fetchJsonWithTimeout(
      `${API_BASE_URL}/api/audio/${encodeURIComponent(trackId)}`,
      4000
    ).catch(() => null);
    const directTask = resolveDirectBrowserStreams(trackId).catch(() => []);

    const [workerData, directList] = await Promise.all([workerTask, directTask]);
    if (gen !== this.loadGeneration) return;

    const candidateUrls = [];
    const pushUnique = (u) => {
      if (u && typeof u === "string" && /^https?:\/\//i.test(u) && !candidateUrls.includes(u)) {
        candidateUrls.push(u);
      }
    };

    // Prioritize browser-resolved &local=true Invidious & Piped streams first (matched to client session/region),
    // followed by Worker-resolved proxied URLs
    let hintDuration = 0;
    for (const item of directList) {
      pushUnique(item.url);
      if (!hintDuration && item.duration > 0) hintDuration = Number(item.duration);
    }
    if (workerData) {
      if (Array.isArray(workerData.urls)) {
        workerData.urls.forEach(pushUnique);
      }
      pushUnique(workerData.url);
      if (!hintDuration && workerData.duration > 0) hintDuration = Number(workerData.duration);
    }

    if (candidateUrls.length > 0) {
      this.mode = "native";
      this.nativeDurationHint = hintDuration;
      this.streamCandidates = candidateUrls;
      this.streamIndex = 0;
      this.applyCurrentStreamCandidate();
      return;
    }

    // Step 3: Automatic fallback to YouTube IFrame (Mode 3) only if all sources returned empty
    await this.activateYouTubeFallback(trackId, gen);
  }

  applyCurrentStreamCandidate() {
    const nextUrl = this.streamCandidates[this.streamIndex];
    if (!nextUrl) return false;
    this.audio.removeAttribute("crossorigin");
    this.audio.src = nextUrl;
    this.audio.volume = this.muted ? 0 : this.volume;
    this.audio.load();
    this.emitState({ buffering: this.wantAutoPlayOnRecover });
    if (this.wantAutoPlayOnRecover) {
      const p = this.audio.play();
      if (p && typeof p.catch === "function") {
        p.catch((err) => {
          if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) return;
          if (this.mode === "native") {
            this.advanceStreamOrFallback(this.loadGeneration);
          }
        });
      }
    }
    return true;
  }

  advanceStreamOrFallback(gen) {
    if (gen !== this.loadGeneration || this.mode !== "native" || !this.trackId) return;
    this.streamIndex += 1;
    if (this.streamIndex < this.streamCandidates.length) {
      this.applyCurrentStreamCandidate();
      return;
    }
    const resumeAutoPlay = this.wantAutoPlayOnRecover;
    this.wantAutoPlayOnRecover = false;
    this.activateYouTubeFallback(this.trackId, gen, resumeAutoPlay);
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

  async activateYouTubeFallback(trackId, gen, autoPlay = false) {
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
        if (autoPlay && typeof this.ytPlayer.loadVideoById === "function") {
          this.ytPlayer.loadVideoById({ videoId: trackId, startSeconds: 0 });
        } else {
          this.ytPlayer.cueVideoById({ videoId: trackId, startSeconds: 0 });
        }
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
          autoplay: autoPlay ? 1 : 0,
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
      if (this.mode === "native") this.wantAutoPlayOnRecover = true;
      const p = this.audio.play();
      if (p && typeof p.catch === "function") {
        p.catch((err) => {
          // Do NOT drop to YouTube on autoplay gesture block or concurrent load abort
          if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) {
            this.emitState({ buffering: false });
            return;
          }
          if (this.mode === "native" && this.trackId) {
            this.advanceStreamOrFallback(this.loadGeneration);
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
    this.wantAutoPlayOnRecover = false;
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
