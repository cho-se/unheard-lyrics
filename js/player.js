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

export class YouTubeSyncPlayer {
  constructor({ mountId, fallbackId, onTimeUpdate }) {
    this.mountId = mountId;
    this.fallbackId = fallbackId;
    this.onTimeUpdate = onTimeUpdate;

    this.player = null;
    this.ready = false;
    this.currentTrackId = null;
    this.pendingSeek = null;
    this.pollTimer = 0;
  }

  async loadTrack(trackId) {
    this.stopPolling();
    this.currentTrackId = trackId;
    this.pendingSeek = null;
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
              this.startPolling();
            } else {
              this.stopPolling();
              this.emitCurrentTime();
            }
          },
          onError: () => {
            this.stopPolling();
            this.setFallbackVisible(true, this.currentTrackId);
          },
        },
      });
    } catch {
      this.setFallbackVisible(true, trackId);
    }
  }

  seekTo(seconds) {
    const target = Math.max(0, Number(seconds) || 0);
    if (!this.player || !this.ready || typeof this.player.seekTo !== "function") {
      this.pendingSeek = target;
      return;
    }
    try {
      this.player.seekTo(target, true);
      if (typeof this.player.playVideo === "function") {
        this.player.playVideo();
      }
      if (typeof this.onTimeUpdate === "function") {
        this.onTimeUpdate(target);
      }
    } catch {
      // Ignore if iframe blocked playback
    }
  }

  emitCurrentTime() {
    if (!this.player || !this.ready || typeof this.player.getCurrentTime !== "function") {
      return;
    }
    try {
      const sec = this.player.getCurrentTime();
      if (typeof sec === "number" && !Number.isNaN(sec) && typeof this.onTimeUpdate === "function") {
        this.onTimeUpdate(sec);
      }
    } catch {
      // Ignore transient iframe read errors
    }
  }

  startPolling() {
    if (this.pollTimer) return;
    this.emitCurrentTime();
    this.pollTimer = window.setInterval(() => {
      this.emitCurrentTime();
    }, 100);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = 0;
    }
  }

  pause() {
    this.stopPolling();
    if (this.player && this.ready && typeof this.player.pauseVideo === "function") {
      try {
        this.player.pauseVideo();
      } catch {
        // Ignore
      }
    }
  }

  destroyPlayer() {
    this.stopPolling();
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
