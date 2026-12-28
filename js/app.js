import {
  API_BASE_URL,
  extractYoutubeId,
  getThumbUrl,
  resolveAvatarSrc,
} from "./config.js?v=20261228c";
import {
  detectInitialLanguage,
  applyTranslations,
  onLanguageChange,
  getLang,
  t,
} from "./i18n.js?v=20261228c";
import {
  initAuth,
  getCurrentUser,
  getAuthToken,
  onAuthChange,
  requireAuth,
  copyToClipboard,
} from "./auth.js?v=20261228c";
import { AmbientShaderController } from "./shader.js?v=20261228c";
import {
  parseLyrics,
  detectLrcContent,
  detectEnhancedLrcContent,
  findActiveLineIndex,
  stripLrcTimestamps,
} from "./lrc.js?v=20261228c";
import { HybridAudioPlayer } from "./player.js?v=20261228c";

const ambientShader = new AmbientShaderController();
let audioPlayer = null;
let isSeekingRange = false;

// Feed State
let currentFilter = "votes";
let currentQuery = "";
let feedItems = [];
let searchDebounceTimer = 0;

// Viewer & 60fps Word-by-Word State
let activeLyric = null;
let siblingVersions = [];
let parsedActiveLyrics = { isSynced: false, isWordSynced: false, lines: [], meta: {} };
let renderedLineRefs = []; // Array<{ el: HTMLElement, wordEls: HTMLElement[] | null }>
let activeLineIndex = -1;
let showTimestamps = true;
let userScrollingUntil = 0;

// Modals & Drawer State
let editingLyricId = null;
let uploadCloseTimer = 0;
let drawerCloseTimer = 0;

function authHeaders(extra = {}) {
  const token = getAuthToken();
  return token
    ? { ...extra, Authorization: `Bearer ${token}` }
    : { ...extra };
}

function formatClockTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function renderHybridPlayerUi(state) {
  const nativeCard = document.getElementById("native-player-card");
  const ytWrap = document.getElementById("yt-player-wrapper");
  const badge = document.getElementById("native-player-badge");
  const playBtn = document.getElementById("native-play-btn");
  const playIcon = document.getElementById("native-play-icon");
  const muteIcon = document.getElementById("native-mute-icon");
  const volRange = document.getElementById("native-volume-range");

  if (!nativeCard || !ytWrap) return;

  const isYouTube = state.mode === "youtube";
  nativeCard.hidden = isYouTube;
  ytWrap.hidden = !isYouTube;

  if (badge) {
    badge.classList.toggle("is-adfree", state.mode === "native" || state.mode === "local");
    if (state.mode === "loading") badge.textContent = t("loadingAudio");
    else if (state.mode === "local") badge.textContent = t("badgeLocalAudio");
    else badge.textContent = t("badgeAdFree");
  }

  if (playBtn && playIcon) {
    const isBusy = state.mode === "loading" || state.buffering;
    playBtn.classList.toggle("is-loading", isBusy);
    playBtn.disabled = state.mode === "loading";
    playIcon.textContent = isBusy ? "···" : state.playing ? "❚❚" : "▶";
    playBtn.setAttribute("aria-label", state.playing ? t("pauseAria") : t("playAria"));
  }

  if (muteIcon) {
    muteIcon.textContent = state.muted || state.volume === 0 ? "MUTE" : "VOL";
  }

  if (volRange) {
    const volPct = Math.round((state.muted ? 0 : state.volume) * 100);
    volRange.value = String(state.muted ? 0 : state.volume);
    volRange.style.setProperty("--pct", `${volPct}%`);
  }

  updateNativeProgressBar(state.currentTime, state.duration);
}

function updateNativeProgressBar(currentSec, durationSec) {
  const curEl = document.getElementById("native-time-current");
  const durEl = document.getElementById("native-time-duration");
  const seekEl = document.getElementById("native-seek-range");

  if (curEl) curEl.textContent = formatClockTime(currentSec);
  if (durEl) durEl.textContent = formatClockTime(durationSec);

  if (seekEl && !isSeekingRange) {
    const pct = durationSec > 0 ? Math.min(100, Math.max(0, (currentSec / durationSec) * 100)) : 0;
    seekEl.value = String(Math.round(pct * 10));
    seekEl.style.setProperty("--pct", `${pct.toFixed(2)}%`);
  }
}

function triggerVotePopAnimation(btn) {
  if (!btn) return;
  btn.classList.remove("is-popping");
  void btn.offsetWidth;
  btn.classList.add("is-popping");
}

/* ==========================================================================
   MOBILE NAVIGATION DRAWER
   ========================================================================== */

function setMobileDrawerOpen(open) {
  const btn = document.getElementById("mobile-menu-btn");
  const backdrop = document.getElementById("mobile-drawer-backdrop");
  if (!btn || !backdrop) return;

  clearTimeout(drawerCloseTimer);
  btn.setAttribute("aria-expanded", String(open));

  if (open) {
    backdrop.hidden = false;
    void backdrop.offsetWidth;
    backdrop.classList.add("is-open");
  } else {
    backdrop.classList.remove("is-open");
    drawerCloseTimer = window.setTimeout(() => {
      if (btn.getAttribute("aria-expanded") !== "true") {
        backdrop.hidden = true;
      }
    }, 220);
  }
}

/* ==========================================================================
   CATALOG FEED & SEARCH
   ========================================================================== */

async function loadFeed() {
  const grid = document.getElementById("lyrics-grid");
  const loadingBox = document.getElementById("feed-loading");
  const emptyBox = document.getElementById("feed-empty");
  if (!grid) return;

  if (feedItems.length === 0 && loadingBox) {
    loadingBox.hidden = false;
  }
  if (emptyBox) emptyBox.hidden = true;

  const params = new URLSearchParams();
  if (currentQuery) params.set("q", currentQuery);
  if (currentFilter === "recent") params.set("sort", "recent");
  else params.set("sort", "votes");
  if (currentFilter === "mine") params.set("mine", "1");

  try {
    const res = await fetch(`${API_BASE_URL}/api/lyrics?${params.toString()}`, {
      headers: authHeaders(),
    });
    if (res.status === 401 && currentFilter === "mine") {
      currentFilter = "votes";
      syncFilterTabUi();
      return loadFeed();
    }
    if (!res.ok) throw new Error("feed_error");

    const data = await res.json();
    feedItems = Array.isArray(data.lyrics) ? data.lyrics : [];
    renderFeed();
  } catch {
    feedItems = [];
    renderFeed();
  } finally {
    if (loadingBox) loadingBox.hidden = true;
  }
}

function getFormatBadgeLabel(item) {
  const fmt = (item.format || "").toLowerCase();
  if (fmt === "lrc" || detectLrcContent(item.content)) {
    return detectEnhancedLrcContent(item.content) ? "ELRC" : "LRC";
  }
  return "TXT";
}

function renderFeed() {
  const grid = document.getElementById("lyrics-grid");
  const emptyBox = document.getElementById("feed-empty");
  const emptyTitle = document.getElementById("feed-empty-title");
  const emptyDesc = document.getElementById("feed-empty-desc");
  if (!grid) return;

  grid.replaceChildren();

  if (feedItems.length === 0) {
    if (emptyBox) {
      emptyBox.hidden = false;
      if (emptyTitle) {
        emptyTitle.textContent = currentQuery
          ? t("emptySearchTitle")
          : t("emptyFeedTitle");
      }
      if (emptyDesc) {
        emptyDesc.textContent = currentQuery
          ? t("emptySearchDesc")
          : t("emptyFeedDesc");
      }
    }
    return;
  }

  if (emptyBox) emptyBox.hidden = true;

  feedItems.forEach((item, index) => {
    const card = document.createElement("article");
    card.className = "lyric-card";
    card.style.setProperty("--card-i", String(Math.min(index, 14)));

    // Media / Thumbnail (with crossOrigin="anonymous" so browser cache stays CORS-clean)
    const media = document.createElement("div");
    media.className = "lyric-card__media";
    const thumb = document.createElement("img");
    thumb.className = "lyric-card__thumb";
    thumb.crossOrigin = "anonymous";
    thumb.loading = "lazy";
    thumb.src = getThumbUrl(item.track_id);
    thumb.alt = `${item.title} — ${item.artist}`;

    const badgeText = getFormatBadgeLabel(item);
    const isSynced = badgeText !== "TXT";
    const badge = document.createElement("span");
    badge.className = `lyric-card__format${isSynced ? " lyric-card__format--lrc" : ""}`;
    badge.textContent = badgeText;

    media.append(thumb, badge);
    media.addEventListener("click", () => openLyricViewer(item));

    // Title & Artist
    const body = document.createElement("div");
    body.className = "lyric-card__body";
    const h2 = document.createElement("h2");
    h2.className = "lyric-card__title";
    h2.textContent = item.title;
    const artist = document.createElement("p");
    artist.className = "lyric-card__artist";
    artist.textContent = item.artist;
    body.append(h2, artist);
    body.addEventListener("click", () => openLyricViewer(item));

    // Footer (Author + Vote)
    const footer = document.createElement("div");
    footer.className = "lyric-card__footer";

    const author = document.createElement("div");
    author.className = "author-chip";
    const av = document.createElement("img");
    av.className = "avatar-mini";
    av.src = resolveAvatarSrc(item.avatar_url);
    av.alt = "";
    av.width = 20;
    av.height = 20;
    const handle = document.createElement("span");
    handle.textContent = `@${item.username || "unheard"}`;
    author.append(av, handle);

    const voteBtn = document.createElement("button");
    voteBtn.type = "button";
    voteBtn.className = `vote-btn${item.user_voted ? " is-voted" : ""}`;
    voteBtn.setAttribute("aria-label", t("voteAria"));
    voteBtn.setAttribute("aria-pressed", String(Boolean(item.user_voted)));

    const tri = document.createElement("span");
    tri.setAttribute("aria-hidden", "true");
    tri.textContent = "▲";
    const cnt = document.createElement("span");
    cnt.textContent = String(item.votes_count ?? 0);
    voteBtn.append(tri, cnt);

    voteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      triggerVotePopAnimation(voteBtn);
      handleToggleVote(item.id, (updated) => {
        item.user_voted = updated.voted;
        item.votes_count = updated.votes_count;
        voteBtn.classList.toggle("is-voted", updated.voted);
        voteBtn.setAttribute("aria-pressed", String(updated.voted));
        cnt.textContent = String(updated.votes_count);
      });
    });

    footer.append(author, voteBtn);
    card.append(media, body, footer);
    grid.appendChild(card);
  });
}

function syncFilterTabUi() {
  document.querySelectorAll(".filter-tab").forEach((btn) => {
    const active = btn.getAttribute("data-filter") === currentFilter;
    btn.classList.toggle("is-active", active);
  });
}

/* ==========================================================================
   VOTING
   ========================================================================== */

function handleToggleVote(lyricId, onUpdated) {
  requireAuth(async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/api/lyrics/${encodeURIComponent(lyricId)}/vote`, {
        method: "POST",
        headers: authHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (typeof onUpdated === "function") {
        onUpdated(data);
      }
      const match = feedItems.find((x) => x.id === lyricId);
      if (match) {
        match.user_voted = data.voted;
        match.votes_count = data.votes_count;
      }
    } catch {
      // Ignore transient network errors
    }
  });
}

/* ==========================================================================
   VIEWER, LIVE SHADER & 60FPS WORD-BY-WORD LRC SYNC
   ========================================================================== */

function updateShaderToggleButton() {
  const btn = document.getElementById("btn-toggle-shader");
  if (!btn) return;
  const on = ambientShader.isEnabled();
  btn.textContent = on ? t("shaderOn") : t("shaderOff");
  btn.classList.toggle("is-active", on);
}

function updateTimestampToggleButton() {
  const btn = document.getElementById("btn-toggle-timestamps");
  const container = document.getElementById("viewer-lyrics-lines");
  if (!btn || !container) return;

  if (!parsedActiveLyrics.isSynced) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  btn.textContent = showTimestamps ? t("timestampsOn") : t("timestampsOff");
  btn.classList.toggle("is-active", showTimestamps);
  container.classList.toggle("hide-timestamps", !showTimestamps);
}

function updateDownloadButtonLabel() {
  const btn = document.getElementById("btn-download-lyric");
  if (!btn || !activeLyric) return;
  const ext = parsedActiveLyrics.isSynced || activeLyric.format === "lrc" ? "lrc" : "txt";
  btn.textContent = t("btnDownloadLyric", { ext });
}

export function renderViewerLines() {
  const container = document.getElementById("viewer-lyrics-lines");
  const hint = document.getElementById("viewer-sync-hint");
  if (!container || !activeLyric) return;

  parsedActiveLyrics = parseLyrics(activeLyric.content, activeLyric.format);
  activeLineIndex = -1;
  renderedLineRefs = [];
  container.classList.remove("has-active-line");
  container.replaceChildren();

  const badgeEl = document.getElementById("viewer-format-badge");
  if (badgeEl) {
    badgeEl.textContent = getFormatBadgeLabel(activeLyric);
  }

  if (hint) {
    hint.textContent = parsedActiveLyrics.isSynced
      ? t("syncHintLrc")
      : t("syncHintTxt");
  }

  parsedActiveLyrics.lines.forEach((line, idx) => {
    const row = document.createElement("div");
    const isEmpty = !line.text.trim();
    const hasWords = Array.isArray(line.words) && line.words.length > 0;

    row.className = [
      "lyric-line",
      parsedActiveLyrics.isSynced ? "is-synced" : "",
      hasWords ? "is-word-line" : "",
      isEmpty && parsedActiveLyrics.isSynced ? "lyric-line--instrumental" : "",
    ]
      .filter(Boolean)
      .join(" ");
    row.dataset.index = String(idx);

    if (parsedActiveLyrics.isSynced && line.timeTag) {
      const timeSpan = document.createElement("span");
      timeSpan.className = "lyric-line__time";
      timeSpan.textContent = line.timeTag;
      row.appendChild(timeSpan);
    }

    const textWrap = document.createElement("span");
    textWrap.className = "lyric-line__text";

    let wordRefs = null;

    if (hasWords && !isEmpty) {
      wordRefs = [];
      line.words.forEach((w, wIdx) => {
        const wordWrap = document.createElement("span");
        wordWrap.className = "lyric-word is-word-future";

        const tagSpan = document.createElement("span");
        tagSpan.className = "lyric-word__tag";
        tagSpan.textContent = w.timeTag;

        // Preserve trailing/leading space naturally outside clipped gradient glyph box
        const trimmedWord = w.text.trim();
        const needsSpaceAfter =
          /\s$/.test(w.text) || (wIdx < line.words.length - 1 && !/^\s/.test(line.words[wIdx + 1].text));

        const glyphSpan = document.createElement("span");
        glyphSpan.className = "lyric-word__text";
        glyphSpan.textContent = trimmedWord;

        wordWrap.append(tagSpan, glyphSpan);
        if (needsSpaceAfter) {
          wordWrap.appendChild(document.createTextNode(" "));
        }

        wordWrap.addEventListener("click", (e) => {
          e.stopPropagation();
          userScrollingUntil = 0;
          audioPlayer?.seekTo(w.startTime);
          updatePlaybackSync(w.startTime, true);
        });

        textWrap.appendChild(wordWrap);
        wordRefs.push({
          wrapEl: wordWrap,
          glyphEl: glyphSpan,
          startTime: w.startTime,
          endTime: w.endTime,
        });
      });
    } else {
      textWrap.textContent =
        line.text.trim() || (parsedActiveLyrics.isSynced ? "♪ · · ·" : "\u00A0");
    }

    row.appendChild(textWrap);

    if (parsedActiveLyrics.isSynced && typeof line.time === "number") {
      row.addEventListener("click", () => {
        userScrollingUntil = 0;
        audioPlayer?.seekTo(line.time);
        updatePlaybackSync(line.time, true);
      });
    }

    container.appendChild(row);
    renderedLineRefs.push({ el: row, wordEls: wordRefs });
  });

  updateTimestampToggleButton();
  updateDownloadButtonLabel();
}

function setLineWordsCompleted(lineIdx, completed) {
  const ref = renderedLineRefs[lineIdx];
  if (!ref || !ref.wordEls) return;
  for (let k = 0; k < ref.wordEls.length; k++) {
    const w = ref.wordEls[k];
    w.wrapEl.classList.toggle("is-word-sung", completed);
    w.wrapEl.classList.toggle("is-word-future", !completed);
    w.wrapEl.classList.remove("is-word-active");
    w.glyphEl.style.setProperty("--p", completed ? "100%" : "0%");
  }
}

function updateActiveLineWordSweep(lineIdx, currentTimeSec) {
  const ref = renderedLineRefs[lineIdx];
  if (!ref || !ref.wordEls) return;

  for (let k = 0; k < ref.wordEls.length; k++) {
    const w = ref.wordEls[k];
    if (currentTimeSec >= w.endTime) {
      if (!w.wrapEl.classList.contains("is-word-sung")) {
        w.wrapEl.classList.add("is-word-sung");
        w.wrapEl.classList.remove("is-word-future", "is-word-active");
        w.glyphEl.style.setProperty("--p", "100%");
      }
    } else if (currentTimeSec < w.startTime) {
      if (!w.wrapEl.classList.contains("is-word-future")) {
        w.wrapEl.classList.add("is-word-future");
        w.wrapEl.classList.remove("is-word-sung", "is-word-active");
        w.glyphEl.style.setProperty("--p", "0%");
      }
    } else {
      const span = Math.max(0.05, w.endTime - w.startTime);
      const pct = Math.min(100, Math.max(0, ((currentTimeSec - w.startTime) / span) * 100));
      w.wrapEl.classList.add("is-word-active");
      w.wrapEl.classList.remove("is-word-sung", "is-word-future");
      w.glyphEl.style.setProperty("--p", `${pct.toFixed(1)}%`);
    }
  }
}

function scrollLineToCenter(lineEl) {
  const container = document.getElementById("viewer-lyrics-lines");
  if (!container || !lineEl) return;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const containerHeight = container.clientHeight;

  if (container.scrollHeight > containerHeight + 20) {
    const targetTop =
      lineEl.offsetTop - container.offsetTop - containerHeight / 2 + lineEl.offsetHeight / 2;
    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: reduced ? "auto" : "smooth",
    });
  } else {
    lineEl.scrollIntoView({
      behavior: reduced ? "auto" : "smooth",
      block: "center",
    });
  }
}

export function updatePlaybackSync(currentTimeSec, forceScroll = false) {
  if (!parsedActiveLyrics.isSynced || renderedLineRefs.length === 0) return;

  const newIdx = findActiveLineIndex(parsedActiveLyrics.lines, currentTimeSec);
  const container = document.getElementById("viewer-lyrics-lines");

  if (newIdx !== activeLineIndex || forceScroll) {
    activeLineIndex = newIdx;
    if (container) {
      container.classList.toggle("has-active-line", newIdx >= 0);
    }

    for (let i = 0; i < renderedLineRefs.length; i++) {
      const ref = renderedLineRefs[i];
      const dist = newIdx < 0 ? 0 : Math.abs(i - newIdx);
      const isAct = i === newIdx;

      ref.el.classList.toggle("is-active", isAct);
      ref.el.classList.toggle("is-near", !isAct && newIdx >= 0 && dist === 1);
      ref.el.classList.toggle("is-far", !isAct && newIdx >= 0 && dist >= 2);

      if (ref.wordEls && !isAct) {
        setLineWordsCompleted(i, newIdx >= 0 && i < newIdx);
      }
    }

    if (newIdx >= 0 && renderedLineRefs[newIdx]) {
      if (forceScroll || Date.now() > userScrollingUntil) {
        scrollLineToCenter(renderedLineRefs[newIdx].el);
      }
    }
  }

  if (newIdx >= 0) {
    updateActiveLineWordSweep(newIdx, currentTimeSec);
  }
}

function renderVersionsBar() {
  const bar = document.getElementById("viewer-versions-bar");
  const list = document.getElementById("viewer-versions-list");
  if (!bar || !list || !activeLyric) return;

  if (siblingVersions.length <= 1) {
    bar.hidden = true;
    return;
  }

  bar.hidden = false;
  list.replaceChildren();
  siblingVersions.forEach((ver) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn btn--compact${ver.id === activeLyric.id ? " is-active" : ""}`;
    const fmt = getFormatBadgeLabel(ver);
    btn.textContent = `@${ver.username || "unheard"} · ${fmt} (▲ ${ver.votes_count ?? 0})`;
    btn.addEventListener("click", () => {
      if (ver.id !== activeLyric.id) {
        openLyricViewer(ver, { keepPlayer: true, siblings: siblingVersions });
      }
    });
    list.appendChild(btn);
  });
}

async function fetchSiblingVersions(trackId) {
  try {
    const res = await fetch(`${API_BASE_URL}/api/lyrics/${encodeURIComponent(trackId)}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (activeLyric && activeLyric.track_id === trackId && Array.isArray(data.lyrics)) {
      siblingVersions = data.lyrics;
      renderVersionsBar();
    }
  } catch {
    // Ignore
  }
}

export async function openLyricViewer(lyric, opts = {}) {
  activeLyric = lyric;
  siblingVersions = opts.siblings || [];
  setMobileDrawerOpen(false);

  const catalogView = document.getElementById("catalog-view");
  const viewerView = document.getElementById("viewer-view");
  if (catalogView && viewerView) {
    catalogView.classList.remove("is-view-active");
    catalogView.hidden = true;
    viewerView.hidden = false;
    void viewerView.offsetWidth;
    viewerView.classList.add("is-view-active");
  }

  if (!opts.skipHistory) {
    const url = new URL(window.location.href);
    url.search = `?id=${encodeURIComponent(lyric.id)}`;
    window.history.pushState({ lyricId: lyric.id }, "", url);
  }
  window.scrollTo({ top: 0, behavior: "auto" });

  document.getElementById("viewer-title").textContent = lyric.title;
  document.getElementById("viewer-artist").textContent = lyric.artist;

  const thumbUrl = getThumbUrl(lyric.track_id);
  const nativeThumb = document.getElementById("native-player-thumb");
  if (nativeThumb) nativeThumb.src = thumbUrl;
  const nativeTitle = document.getElementById("native-player-title");
  if (nativeTitle) nativeTitle.textContent = lyric.title;
  const nativeArtist = document.getElementById("native-player-artist");
  if (nativeArtist) nativeArtist.textContent = lyric.artist;

  const av = document.getElementById("viewer-author-avatar");
  if (av) av.src = resolveAvatarSrc(lyric.avatar_url);
  document.getElementById("viewer-author-name").textContent = `@${lyric.username || "unheard"}`;

  const voteBtn = document.getElementById("viewer-vote-btn");
  const voteCnt = document.getElementById("viewer-vote-count");
  if (voteBtn && voteCnt) {
    voteBtn.classList.toggle("is-voted", Boolean(lyric.user_voted));
    voteCnt.textContent = String(lyric.votes_count ?? 0);
  }

  const currentUser = getCurrentUser();
  const isOwner = Boolean(
    lyric.is_owner || (currentUser && lyric.author_id === currentUser.id)
  );
  const ownerActions = document.getElementById("viewer-owner-actions");
  if (ownerActions) ownerActions.hidden = !isOwner;

  renderViewerLines();
  renderVersionsBar();

  // Activate Ambient Shader & YouTube Player
  ambientShader.setViewerActive(true, lyric.track_id);
  updateShaderToggleButton();

  if (!opts.keepPlayer) {
    audioPlayer?.load(lyric.track_id, {
      title: lyric.title,
      artist: lyric.artist,
      thumbUrl,
    });
  }

  if (!opts.siblings) {
    fetchSiblingVersions(lyric.track_id);
  }
}

export function closeLyricViewer(skipHistory = false) {
  activeLyric = null;
  siblingVersions = [];
  renderedLineRefs = [];
  audioPlayer?.pause();
  ambientShader.setViewerActive(false);

  const catalogView = document.getElementById("catalog-view");
  const viewerView = document.getElementById("viewer-view");
  if (catalogView && viewerView) {
    viewerView.classList.remove("is-view-active");
    viewerView.hidden = true;
    catalogView.hidden = false;
    void catalogView.offsetWidth;
    catalogView.classList.add("is-view-active");
  }

  if (!skipHistory) {
    const url = new URL(window.location.href);
    url.search = "";
    window.history.pushState({}, "", url);
  }
  loadFeed();
}

async function openFromDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const itemId = (params.get("id") || "").trim();
  const trackParam = (params.get("track") || "").trim();

  if (itemId) {
    try {
      const res = await fetch(`${API_BASE_URL}/api/lyrics/item/${encodeURIComponent(itemId)}`, {
        headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.lyric) {
          await openLyricViewer(data.lyric, { skipHistory: true });
          return true;
        }
      }
    } catch {
      // Fallback to feed
    }
  } else if (trackParam) {
    const cleanTrack = extractYoutubeId(trackParam) || trackParam;
    try {
      const res = await fetch(`${API_BASE_URL}/api/lyrics/${encodeURIComponent(cleanTrack)}`, {
        headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.lyrics) && data.lyrics.length > 0) {
          await openLyricViewer(data.lyrics[0], {
            skipHistory: true,
            siblings: data.lyrics,
          });
          return true;
        }
      }
    } catch {
      // Fallback to feed
    }
  }

  return false;
}

/* ==========================================================================
   UPLOAD & EDIT LYRIC MODAL
   ========================================================================== */

function setUploadStatus(msg) {
  const el = document.getElementById("lyric-form-status");
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.classList.add("is-error");
  el.textContent = msg;
}

function updateYtPreviewStrip(rawValue) {
  const trackId = extractYoutubeId(rawValue);
  const strip = document.getElementById("yt-preview-strip");
  const img = document.getElementById("yt-preview-img");
  const code = document.getElementById("yt-preview-id");
  if (!strip || !img || !code) return trackId;

  if (trackId) {
    img.crossOrigin = "anonymous";
    img.src = getThumbUrl(trackId);
    code.textContent = trackId;
    strip.hidden = false;
  } else {
    strip.hidden = true;
  }
  return trackId;
}

function openUploadModal(editItem = null) {
  setMobileDrawerOpen(false);
  requireAuth(() => {
    const backdrop = document.getElementById("upload-modal-backdrop");
    const titleEl = document.getElementById("upload-modal-title");
    const submitLabel = document.getElementById("lyric-submit-label");
    const ytInput = document.getElementById("lyric-yt-input");
    const songTitleInput = document.getElementById("lyric-title-input");
    const artistInput = document.getElementById("lyric-artist-input");
    const formatSelect = document.getElementById("lyric-format-select");
    const contentInput = document.getElementById("lyric-content-input");
    if (!backdrop) return;

    clearTimeout(uploadCloseTimer);
    setUploadStatus("");

    if (editItem) {
      editingLyricId = editItem.id;
      if (titleEl) titleEl.textContent = t("uploadModalTitleEdit");
      if (submitLabel) submitLabel.textContent = t("btnSaveEditLyric");
      if (ytInput) ytInput.value = `https://music.youtube.com/watch?v=${editItem.track_id}`;
      if (songTitleInput) songTitleInput.value = editItem.title || "";
      if (artistInput) artistInput.value = editItem.artist || "";
      if (formatSelect) formatSelect.value = editItem.format === "lrc" ? "lrc" : "txt";
      if (contentInput) contentInput.value = editItem.content || "";
      updateYtPreviewStrip(editItem.track_id);
    } else {
      editingLyricId = null;
      if (titleEl) titleEl.textContent = t("uploadModalTitleNew");
      if (submitLabel) submitLabel.textContent = t("btnSaveNewLyric");
      const queryYtId = extractYoutubeId(currentQuery);
      if (ytInput) {
        ytInput.value = queryYtId ? `https://music.youtube.com/watch?v=${queryYtId}` : "";
      }
      if (songTitleInput) songTitleInput.value = "";
      if (artistInput) artistInput.value = "";
      if (formatSelect) formatSelect.value = "lrc";
      if (contentInput) contentInput.value = "";
      updateYtPreviewStrip(ytInput?.value || "");
    }

    backdrop.hidden = false;
    void backdrop.offsetWidth;
    backdrop.classList.add("is-open");
    document.body.classList.add("modal-open");
    ytInput?.focus();
  });
}

function closeUploadModal() {
  const backdrop = document.getElementById("upload-modal-backdrop");
  if (!backdrop || backdrop.hidden) return;
  backdrop.classList.remove("is-open");

  if (document.getElementById("account-modal-backdrop")?.hidden !== false) {
    document.body.classList.remove("modal-open");
  }

  clearTimeout(uploadCloseTimer);
  uploadCloseTimer = window.setTimeout(() => {
    backdrop.hidden = true;
  }, 190);
}

/* ==========================================================================
   INITIALIZATION & EVENTS
   ========================================================================== */

function initEvents() {
  // Language selectors (Desktop + Mobile Drawer synced)
  const langSelect = document.getElementById("lang-select");
  const mobileLangSelect = document.getElementById("mobile-lang-select");

  const initialLang = detectInitialLanguage();
  applyTranslations(initialLang);
  if (mobileLangSelect) mobileLangSelect.value = getLang();

  langSelect?.addEventListener("change", (e) => {
    applyTranslations(e.target.value);
  });
  mobileLangSelect?.addEventListener("change", (e) => {
    applyTranslations(e.target.value);
  });

  onLanguageChange((lang) => {
    if (mobileLangSelect && mobileLangSelect.value !== lang) {
      mobileLangSelect.value = lang;
    }
    updateShaderToggleButton();
    updateTimestampToggleButton();
    updateDownloadButtonLabel();
    if (audioPlayer && activeLyric) {
      audioPlayer.emitState();
    }
    renderFeed();
    if (activeLyric) {
      renderViewerLines();
      renderVersionsBar();
    }
  });

  // Mobile Menu Drawer events
  const mobileMenuBtn = document.getElementById("mobile-menu-btn");
  const drawerBackdrop = document.getElementById("mobile-drawer-backdrop");
  mobileMenuBtn?.addEventListener("click", () => {
    const isOpen = mobileMenuBtn.getAttribute("aria-expanded") === "true";
    setMobileDrawerOpen(!isOpen);
  });
  document.getElementById("mobile-drawer-close")?.addEventListener("click", () => {
    setMobileDrawerOpen(false);
  });
  drawerBackdrop?.addEventListener("click", (e) => {
    if (e.target === drawerBackdrop) setMobileDrawerOpen(false);
  });
  document.getElementById("btn-drawer-upload")?.addEventListener("click", () => {
    openUploadModal(null);
  });

  onAuthChange((user) => {
    if (activeLyric) {
      const isOwner = Boolean(user && activeLyric.author_id === user.id);
      activeLyric.is_owner = isOwner;
      const ownerActions = document.getElementById("viewer-owner-actions");
      if (ownerActions) ownerActions.hidden = !isOwner;
    } else {
      loadFeed();
    }
  });

  // Brand Home Link
  document.getElementById("brand-home-link")?.addEventListener("click", (e) => {
    setMobileDrawerOpen(false);
    if (activeLyric) {
      e.preventDefault();
      closeLyricViewer(false);
    }
  });

  // Search Input
  const searchInput = document.getElementById("search-input");
  const clearBtn = document.getElementById("search-clear-btn");

  searchInput?.addEventListener("input", () => {
    const val = searchInput.value.trim();
    if (clearBtn) clearBtn.hidden = val.length === 0;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = window.setTimeout(() => {
      currentQuery = val;
      loadFeed();
    }, 180);
  });

  clearBtn?.addEventListener("click", () => {
    if (searchInput) searchInput.value = "";
    clearBtn.hidden = true;
    currentQuery = "";
    loadFeed();
    searchInput?.focus();
  });

  // Filter Tabs
  document.querySelectorAll(".filter-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetFilter = btn.getAttribute("data-filter") || "votes";
      if (targetFilter === "mine" && !getCurrentUser()) {
        requireAuth(() => {
          currentFilter = "mine";
          syncFilterTabUi();
          loadFeed();
        });
        return;
      }
      currentFilter = targetFilter;
      syncFilterTabUi();
      loadFeed();
    });
  });

  // Open Upload Modal buttons
  document.getElementById("btn-open-upload")?.addEventListener("click", () => openUploadModal(null));
  document.getElementById("btn-empty-upload")?.addEventListener("click", () => openUploadModal(null));
  document.getElementById("upload-modal-close")?.addEventListener("click", closeUploadModal);
  document.getElementById("upload-modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeUploadModal();
  });

  // Escape key closes modals or drawer
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!document.getElementById("account-modal-backdrop")?.hidden) {
        document.getElementById("acc-modal-close")?.click();
      } else if (!document.getElementById("upload-modal-backdrop")?.hidden) {
        closeUploadModal();
      } else if (mobileMenuBtn?.getAttribute("aria-expanded") === "true") {
        setMobileDrawerOpen(false);
        mobileMenuBtn.focus();
      }
    }
  });

  // Upload Form interactions
  const ytInput = document.getElementById("lyric-yt-input");
  const contentInput = document.getElementById("lyric-content-input");
  const formatSelect = document.getElementById("lyric-format-select");
  const fileBtn = document.getElementById("btn-load-lyric-file");
  const fileInput = document.getElementById("lyric-file-input");

  ytInput?.addEventListener("input", () => {
    updateYtPreviewStrip(ytInput.value);
  });

  contentInput?.addEventListener("input", () => {
    if (detectLrcContent(contentInput.value) && formatSelect) {
      formatSelect.value = "lrc";
    }
  });

  fileBtn?.addEventListener("click", () => fileInput?.click());
  fileInput?.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (contentInput) contentInput.value = text;

    const isLrcFile = file.name.toLowerCase().endsWith(".lrc") || detectLrcContent(text);
    if (formatSelect) formatSelect.value = isLrcFile ? "lrc" : "txt";

    const parsed = parseLyrics(text, isLrcFile ? "lrc" : "txt");
    const titleEl = document.getElementById("lyric-title-input");
    const artistEl = document.getElementById("lyric-artist-input");
    if (titleEl && !titleEl.value.trim() && parsed.meta.title) {
      titleEl.value = parsed.meta.title;
    }
    if (artistEl && !artistEl.value.trim() && parsed.meta.artist) {
      artistEl.value = parsed.meta.artist;
    }
    fileInput.value = "";
  });

  document.getElementById("lyric-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    setUploadStatus("");

    const trackId = extractYoutubeId(ytInput?.value || "");
    if (!trackId) {
      setUploadStatus(t("invalidYtUrl"));
      ytInput?.focus();
      return;
    }

    const title = (document.getElementById("lyric-title-input")?.value || "").trim();
    const artist = (document.getElementById("lyric-artist-input")?.value || "").trim();
    const format = (formatSelect?.value || "lrc").toLowerCase();
    const content = (contentInput?.value || "").trim();

    if (!title || !artist || !content) {
      setUploadStatus(t("errMissingFields"));
      return;
    }

    const submitBtn = document.getElementById("lyric-submit-btn");
    const submitLabel = document.getElementById("lyric-submit-label");
    if (submitBtn) submitBtn.disabled = true;
    if (submitLabel) submitLabel.textContent = t("btnSaving");

    try {
      const isEdit = Boolean(editingLyricId);
      const endpoint = isEdit
        ? `${API_BASE_URL}/api/lyrics/${encodeURIComponent(editingLyricId)}`
        : `${API_BASE_URL}/api/lyrics`;

      const res = await fetch(endpoint, {
        method: isEdit ? "PUT" : "POST",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          track_id: trackId,
          title,
          artist,
          format,
          content,
        }),
      });

      if (!res.ok) throw new Error("save_failed");
      const data = await res.json();
      closeUploadModal();

      if (data.lyric) {
        await openLyricViewer(data.lyric, { keepPlayer: isEdit && activeLyric?.track_id === trackId });
      } else {
        loadFeed();
      }
    } catch {
      setUploadStatus(t("errSaveFailed"));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
      if (submitLabel) {
        submitLabel.textContent = editingLyricId
          ? t("btnSaveEditLyric")
          : t("btnSaveNewLyric");
      }
    }
  });

  // Hybrid Audio Player Controls (Modes 1, 2, 3)
  document.getElementById("native-play-btn")?.addEventListener("click", () => {
    audioPlayer?.toggle();
  });

  document.getElementById("native-mute-btn")?.addEventListener("click", () => {
    audioPlayer?.toggleMute();
  });

  const volRange = document.getElementById("native-volume-range");
  volRange?.addEventListener("input", () => {
    audioPlayer?.setVolume(Number(volRange.value));
  });

  const seekRange = document.getElementById("native-seek-range");
  if (seekRange) {
    const startSeek = () => { isSeekingRange = true; };
    const previewSeek = () => {
      const pct = Number(seekRange.value) / 10;
      seekRange.style.setProperty("--pct", `${pct.toFixed(2)}%`);
      const dur = audioPlayer?.getDuration() || 0;
      const previewSec = (pct / 100) * dur;
      const curEl = document.getElementById("native-time-current");
      if (curEl) curEl.textContent = formatClockTime(previewSec);
    };
    const commitSeek = () => {
      if (!isSeekingRange) return;
      isSeekingRange = false;
      const pct = Number(seekRange.value) / 10;
      const dur = audioPlayer?.getDuration() || 0;
      if (dur > 0) {
        audioPlayer?.seekTo((pct / 100) * dur);
      }
    };
    seekRange.addEventListener("pointerdown", startSeek);
    seekRange.addEventListener("touchstart", startSeek, { passive: true });
    seekRange.addEventListener("input", previewSeek);
    seekRange.addEventListener("change", commitSeek);
    seekRange.addEventListener("pointerup", commitSeek);
    seekRange.addEventListener("touchend", commitSeek);
  }

  const localAudioInput = document.getElementById("local-audio-input");
  document.getElementById("btn-local-audio")?.addEventListener("click", () => {
    localAudioInput?.click();
  });
  document.getElementById("btn-local-audio-yt")?.addEventListener("click", () => {
    localAudioInput?.click();
  });
  localAudioInput?.addEventListener("change", () => {
    const file = localAudioInput.files?.[0];
    if (file) {
      audioPlayer?.loadLocalFile(file);
    }
    localAudioInput.value = "";
  });

  document.getElementById("btn-retry-adfree")?.addEventListener("click", () => {
    audioPlayer?.retryAdFree();
  });

  // Viewer Controls
  document.getElementById("btn-back-catalog")?.addEventListener("click", () => {
    closeLyricViewer(false);
  });

  document.getElementById("btn-toggle-shader")?.addEventListener("click", () => {
    ambientShader.toggle();
    updateShaderToggleButton();
  });

  document.getElementById("btn-toggle-timestamps")?.addEventListener("click", () => {
    showTimestamps = !showTimestamps;
    updateTimestampToggleButton();
  });

  document.getElementById("viewer-vote-btn")?.addEventListener("click", (e) => {
    if (!activeLyric) return;
    triggerVotePopAnimation(e.currentTarget);
    handleToggleVote(activeLyric.id, (updated) => {
      if (!activeLyric) return;
      activeLyric.user_voted = updated.voted;
      activeLyric.votes_count = updated.votes_count;
      document.getElementById("viewer-vote-btn")?.classList.toggle("is-voted", updated.voted);
      const cnt = document.getElementById("viewer-vote-count");
      if (cnt) cnt.textContent = String(updated.votes_count);

      const ver = siblingVersions.find((v) => v.id === activeLyric.id);
      if (ver) {
        ver.votes_count = updated.votes_count;
        ver.user_voted = updated.voted;
        renderVersionsBar();
      }
    });
  });

  document.getElementById("btn-copy-lyric")?.addEventListener("click", (e) => {
    if (!activeLyric) return;
    const textToCopy =
      parsedActiveLyrics.isSynced && !showTimestamps
        ? stripLrcTimestamps(activeLyric.content)
        : activeLyric.content;
    copyToClipboard(textToCopy, e.currentTarget, "btnCopyLyric", "btnCopied");
  });

  document.getElementById("btn-download-lyric")?.addEventListener("click", () => {
    if (!activeLyric) return;
    const ext = parsedActiveLyrics.isSynced || activeLyric.format === "lrc" ? "lrc" : "txt";
    const safeName = `${activeLyric.artist} - ${activeLyric.title}`
      .replace(/[\\/:*?"<>|]+/g, "")
      .trim()
      .slice(0, 120) || activeLyric.track_id;

    const blob = new Blob([activeLyric.content + "\n"], {
      type: "text/plain;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${safeName}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  document.getElementById("btn-copy-link")?.addEventListener("click", (e) => {
    if (!activeLyric) return;
    const shareUrl = new URL(window.location.href);
    shareUrl.search = `?id=${encodeURIComponent(activeLyric.id)}`;
    copyToClipboard(shareUrl.toString(), e.currentTarget, "btnCopyLink", "btnLinkCopied");
  });

  document.getElementById("btn-edit-lyric")?.addEventListener("click", () => {
    if (activeLyric) {
      openUploadModal(activeLyric);
    }
  });

  document.getElementById("btn-delete-lyric")?.addEventListener("click", async () => {
    if (!activeLyric) return;
    if (!window.confirm(t("confirmDeleteLyric"))) return;

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/lyrics/${encodeURIComponent(activeLyric.id)}`,
        {
          method: "DELETE",
          headers: authHeaders(),
        }
      );
      if (!res.ok) throw new Error("delete_failed");
      closeLyricViewer(false);
    } catch {
      window.alert(t("errDeleteFailed"));
    }
  });

  // Pause auto-scroll for ~3s when user manually scrolls
  const linesBox = document.getElementById("viewer-lyrics-lines");
  const markManualScroll = () => {
    userScrollingUntil = Date.now() + 3000;
  };
  linesBox?.addEventListener("wheel", markManualScroll, { passive: true });
  linesBox?.addEventListener("touchmove", markManualScroll, { passive: true });

  // Browser Back / Forward navigation
  window.addEventListener("popstate", async () => {
    const opened = await openFromDeepLink();
    if (!opened && activeLyric) {
      closeLyricViewer(true);
    }
  });
}

// Expose test hooks safely for automated headless browser verification
window.__UNHEARD_LYRICS_DEBUG__ = {
  openLyricViewer,
  updatePlaybackSync,
  ambientShader,
  getAudioPlayer: () => audioPlayer,
};

document.addEventListener("DOMContentLoaded", async () => {
  ambientShader.init();
  audioPlayer = new HybridAudioPlayer({
    mountId: "yt-player-mount",
    fallbackId: "yt-fallback-box",
    onTimeUpdate: (sec, dur) => {
      updateNativeProgressBar(sec, dur);
      updatePlaybackSync(sec, false);
    },
    onStateChange: (state) => {
      renderHybridPlayerUi(state);
    },
  });

  initEvents();
  await initAuth();

  const openedDeepLink = await openFromDeepLink();
  if (!openedDeepLink) {
    await loadFeed();
  }
});
