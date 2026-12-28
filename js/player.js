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

/**
 * YouTube IFrame Player with 60fps `requestAnimationFrame` high-precision clock interpolation.
 * Synchronizes `performance.now()` against `player.getCurrentTime()` so word-by-word Enhanced LRC
 * sweeps smoothly at 60fps without 200ms stutter.
 */
export class YouTubeSyncPlayer {
  constructor({ mountId, fallbackId, onTimeUpdate }) {
    this.mountId = mountId;
    this.fallbackId = fallbackId;
    this.onTimeUpdate = onTimeUpdate;

    this.player = null;
    this.ready = false;
    this.isPlaying = false;
    this.currentTrackId = null;
    this.pendingSeek = null;

    // 60fps interpolation state
    this.rafId = 0;
    this.anchorMediaTime = 0;
    this.anchorPerfNow = 0;
    this.playbackRate = 1;
    this.lastRawPlayerTime = -1;
    this.lastPlayerPollAt = 0;

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        this.stopRaf();
      } else if (this.isPlaying) {
        this.syncAnchorFromPlayer(performance.now(), true);
        this.startRaf();
      }
    });
  }

  async loadTrack(trackId) {
    this.stopRaf();
    this.isPlaying = false;
    this.currentTrackId = trackId;
    this.pendingSeek = null;
    this.anchorMediaTime = 0;
    this.lastRawPlayerTime = -1;
    this.setFallbackVisible(false, trackId);

    try {
      const YT = await ensureYouTubeIframeApi();
      if (trackId !== this.currentTrackId) return;

      if (this.player && this.ready && typeof this.player.cueVideoById === "function") {
        this.player.cueVideoById({ videoId: trackId, startSeconds: 0 });
        return;
      }

      this.destroyPlayer();

      const host = document.getElementById(this.mountId);
      if (!host) return;
      host.replaceChildren();
      const targetDiv = document.createElement("div");
      targetDiv.id = `${this.mountId}-inner`;
      host.appendChild(targetDiv);

      this.player = new YT.Player(targetDiv.id, {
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
            this.ready = true;
            if (this.pendingSeek !== null) {
              const s = this.pendingSeek;
              this.pendingSeek = null;
              this.seekTo(s);
            }
          },
          onStateChange: (ev) => {
            if (ev.data === YT.PlayerState.PLAYING) {
              this.isPlaying = true;
              this.syncAnchorFromPlayer(performance.now(), true);
              this.startRaf();
            } else {
              this.isPlaying = false;
              this.stopRaf();
              this.syncAnchorFromPlayer(performance.now(), true);
              if (typeof this.onTimeUpdate === "function") {
                this.onTimeUpdate(this.anchorMediaTime);
              }
            }
          },
          onPlaybackRateChange: () => {
            this.syncAnchorFromPlayer(performance.now(), true);
          },
          onError: () => {
            this.isPlaying = false;
            this.stopRaf();
            this.setFallbackVisible(true, this.currentTrackId);
          },
        },
      });
    } catch {
      this.setFallbackVisible(true, trackId);
    }
  }

  syncAnchorFromPlayer(now, force = false) {
    if (!this.player || !this.ready || typeof this.player.getCurrentTime !== "function") {
      return;
    }
    if (!force && now - this.lastPlayerPollAt < 180) {
      return;
    }
    this.lastPlayerPollAt = now;

    try {
      const rawTime = this.player.getCurrentTime();
      if (typeof rawTime !== "number" || Number.isNaN(rawTime)) return;

      if (typeof this.player.getPlaybackRate === "function") {
        this.playbackRate = this.player.getPlaybackRate() || 1;
      }

      const estimated =
        this.anchorMediaTime + ((now - this.anchorPerfNow) / 1000) * this.playbackRate;
      const drift = Math.abs(estimated - rawTime);

      // Re-anchor whenever YouTube publishes a fresh timestamp or user scrubs (> 140ms drift)
      if (force || rawTime !== this.lastRawPlayerTime || drift > 0.14) {
        this.lastRawPlayerTime = rawTime;
        this.anchorMediaTime = rawTime;
        this.anchorPerfNow = now;
      }
    } catch {
      // Ignore transient iframe read errors
    }
  }

  getInterpolatedTime(now) {
    this.syncAnchorFromPlayer(now, false);
    if (!this.isPlaying) {
      return this.anchorMediaTime;
    }
    return Math.max(
      0,
      this.anchorMediaTime + ((now - this.anchorPerfNow) / 1000) * this.playbackRate
    );
  }

  startRaf() {
    if (this.rafId || document.hidden) return;

    const loop = (now) => {
      this.rafId = 0;
      if (!this.isPlaying || document.hidden) return;
      const smoothTime = this.getInterpolatedTime(now);
      if (typeof this.onTimeUpdate === "function") {
        this.onTimeUpdate(smoothTime);
      }
      this.rafId = requestAnimationFrame(loop);
    };

    this.rafId = requestAnimationFrame(loop);
  }

  stopRaf() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  seekTo(seconds) {
    const target = Math.max(0, Number(seconds) || 0);
    const now = performance.now();
    this.anchorMediaTime = target;
    this.anchorPerfNow = now;
    this.lastRawPlayerTime = target;

    if (typeof this.onTimeUpdate === "function") {
      this.onTimeUpdate(target);
    }

    if (!this.player || !this.ready || typeof this.player.seekTo !== "function") {
      this.pendingSeek = target;
      return;
    }
    try {
      this.player.seekTo(target, true);
      if (typeof this.player.playVideo === "function") {
        this.player.playVideo();
      }
    } catch {
      // Ignore if iframe blocked playback
    }
  }

  pause() {
    this.isPlaying = false;
    this.stopRaf();
    if (this.player && this.ready && typeof this.player.pauseVideo === "function") {
      try {
        this.player.pauseVideo();
      } catch {
        // Ignore
      }
    }
  }

  destroyPlayer() {
    this.isPlaying = false;
    this.stopRaf();
    this.ready = false;
    if (this.player && typeof this.player.destroy === "function") {
      try {
        this.player.destroy();
      } catch {
        // Ignore
      }
    }
    this.player = null;
  }

  setFallbackVisible(visible, trackId) {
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
}
