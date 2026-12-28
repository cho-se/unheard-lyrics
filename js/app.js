import {
  API_BASE_URL,
  extractYoutubeId,
  getThumbUrl,
  resolveAvatarSrc,
} from "./config.js?v=20261227a";
import {
  detectInitialLanguage,
  applyTranslations,
  onLanguageChange,
  t,
} from "./i18n.js?v=20261227a";
import {
  initAuth,
  getCurrentUser,
  getAuthToken,
  onAuthChange,
  requireAuth,
  copyToClipboard,
} from "./auth.js?v=20261227a";
import { AmbientShaderController } from "./shader.js?v=20261227a";
import {
  parseLyrics,
  detectLrcContent,
  findActiveLineIndex,
  stripLrcTimestamps,
} from "./lrc.js?v=20261227a";
import { YouTubeSyncPlayer } from "./player.js?v=20261227a";

const ambientShader = new AmbientShaderController();
let ytPlayer = null;

// Feed State
let currentFilter = "votes"; // "votes" | "recent" | "mine"
let currentQuery = "";
let feedItems = [];
let searchDebounceTimer = 0;

// Viewer State
let activeLyric = null;
let siblingVersions = [];
let parsedActiveLyrics = { isSynced: false, lines: [], meta: {} };
let activeLineIndex = -1;
let showTimestamps = true;
let userScrollingUntil = 0;

// Upload / Edit Modal State
let editingLyricId = null;

function authHeaders(extra = {}) {
  const token = getAuthToken();
  return token
    ? { ...extra, Authorization: `Bearer ${token}` }
    : { ...extra };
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

  feedItems.forEach((item) => {
    const card = document.createElement("article");
    card.className = "lyric-card";

    // Media / Thumbnail
    const media = document.createElement("div");
    media.className = "lyric-card__media";
    const thumb = document.createElement("img");
    thumb.className = "lyric-card__thumb";
    thumb.loading = "lazy";
    thumb.src = getThumbUrl(item.track_id);
    thumb.alt = `${item.title} — ${item.artist}`;

    const isLrc = (item.format || "").toLowerCase() === "lrc";
    const badge = document.createElement("span");
    badge.className = `lyric-card__format${isLrc ? " lyric-card__format--lrc" : ""}`;
    badge.textContent = isLrc ? "LRC" : "TXT";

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
      // Keep feed item in sync if voted from viewer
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
   VIEWER, LIVE SHADER & REAL-TIME LRC SYNC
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

function renderViewerLines() {
  const container = document.getElementById("viewer-lyrics-lines");
  const hint = document.getElementById("viewer-sync-hint");
  if (!container || !activeLyric) return;

  parsedActiveLyrics = parseLyrics(activeLyric.content, activeLyric.format);
  activeLineIndex = -1;
  container.replaceChildren();

  if (hint) {
    hint.textContent = parsedActiveLyrics.isSynced
      ? t("syncHintLrc")
      : t("syncHintTxt");
  }

  parsedActiveLyrics.lines.forEach((line, idx) => {
    const row = document.createElement("div");
    const isEmpty = !line.text.trim();
    row.className = `lyric-line${parsedActiveLyrics.isSynced ? " is-synced" : ""}${
      isEmpty && parsedActiveLyrics.isSynced ? " lyric-line--instrumental" : ""
    }`;
    row.dataset.index = String(idx);

    if (parsedActiveLyrics.isSynced && line.timeTag) {
      const timeSpan = document.createElement("span");
      timeSpan.className = "lyric-line__time";
      timeSpan.textContent = line.timeTag;
      row.appendChild(timeSpan);
    }

    const textSpan = document.createElement("span");
    textSpan.className = "lyric-line__text";
    textSpan.textContent = line.text.trim() || (parsedActiveLyrics.isSynced ? "♪ · · ·" : "\u00A0");
    row.appendChild(textSpan);

    if (parsedActiveLyrics.isSynced && typeof line.time === "number") {
      row.addEventListener("click", () => {
        userScrollingUntil = 0;
        ytPlayer?.seekTo(line.time);
        highlightActiveLine(idx, true);
      });
    }

    container.appendChild(row);
  });

  updateTimestampToggleButton();
  updateDownloadButtonLabel();
}

function highlightActiveLine(newIdx, forceScroll = false) {
  if (newIdx === activeLineIndex && !forceScroll) return;
  activeLineIndex = newIdx;

  const container = document.getElementById("viewer-lyrics-lines");
  if (!container) return;

  const nodes = container.children;
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    el.classList.toggle("is-active", i === newIdx);
    el.classList.toggle("is-past", newIdx >= 0 && i < newIdx);
  }

  if (newIdx >= 0 && nodes[newIdx]) {
    const now = Date.now();
    if (forceScroll || now > userScrollingUntil) {
      const activeEl = nodes[newIdx];
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      activeEl.scrollIntoView({
        behavior: reduced ? "auto" : "smooth",
        block: "center",
      });
    }
  }
}

function handlePlayerTimeUpdate(currentTimeSec) {
  if (!parsedActiveLyrics.isSynced) return;
  const idx = findActiveLineIndex(parsedActiveLyrics.lines, currentTimeSec);
  highlightActiveLine(idx, false);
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
    const fmt = (ver.format || "txt").toUpperCase();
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

  document.getElementById("catalog-view").hidden = true;
  document.getElementById("viewer-view").hidden = false;

  if (!opts.skipHistory) {
    const url = new URL(window.location.href);
    url.search = `?id=${encodeURIComponent(lyric.id)}`;
    window.history.pushState({ lyricId: lyric.id }, "", url);
  }
  window.scrollTo({ top: 0, behavior: "auto" });

  // Populate Metadata
  document.getElementById("viewer-title").textContent = lyric.title;
  document.getElementById("viewer-artist").textContent = lyric.artist;
  const isLrc = (lyric.format || "").toLowerCase() === "lrc";
  document.getElementById("viewer-format-badge").textContent = isLrc ? "LRC" : "TXT";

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
    ytPlayer?.loadTrack(lyric.track_id);
  }

  if (!opts.siblings) {
    fetchSiblingVersions(lyric.track_id);
  }
}

export function closeLyricViewer(skipHistory = false) {
  activeLyric = null;
  siblingVersions = [];
  ytPlayer?.pause();
  ambientShader.setViewerActive(false);

  document.getElementById("viewer-view").hidden = true;
  document.getElementById("catalog-view").hidden = false;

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
    img.src = getThumbUrl(trackId);
    code.textContent = trackId;
    strip.hidden = false;
  } else {
    strip.hidden = true;
  }
  return trackId;
}

function openUploadModal(editItem = null) {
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
    document.body.classList.add("modal-open");
    ytInput?.focus();
  });
}

function closeUploadModal() {
  const backdrop = document.getElementById("upload-modal-backdrop");
  if (!backdrop || backdrop.hidden) return;
  backdrop.hidden = true;
  if (document.getElementById("account-modal-backdrop")?.hidden !== false) {
    document.body.classList.remove("modal-open");
  }
}

/* ==========================================================================
   INITIALIZATION & EVENTS
   ========================================================================== */

function initEvents() {
  // Language switcher
  const langSelect = document.getElementById("lang-select");
  applyTranslations(detectInitialLanguage());
  langSelect?.addEventListener("change", (e) => {
    applyTranslations(e.target.value);
  });

  onLanguageChange(() => {
    updateShaderToggleButton();
    updateTimestampToggleButton();
    updateDownloadButtonLabel();
    renderFeed();
    if (activeLyric) {
      renderViewerLines();
      renderVersionsBar();
    }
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
    }, 200);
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

  // Escape key closes modals
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!document.getElementById("account-modal-backdrop")?.hidden) {
        document.getElementById("acc-modal-close")?.click();
      } else if (!document.getElementById("upload-modal-backdrop")?.hidden) {
        closeUploadModal();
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

    // Auto-fill Title/Artist from .lrc metadata tags if blank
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

  document.getElementById("viewer-vote-btn")?.addEventListener("click", () => {
    if (!activeLyric) return;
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

  // Pause auto-scroll briefly when user manually scrolls lyrics
  const linesBox = document.getElementById("viewer-lyrics-lines");
  const markManualScroll = () => {
    userScrollingUntil = Date.now() + 3500;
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

document.addEventListener("DOMContentLoaded", async () => {
  ambientShader.init();
  ytPlayer = new YouTubeSyncPlayer({
    mountId: "yt-player-mount",
    fallbackId: "yt-fallback-box",
    onTimeUpdate: handlePlayerTimeUpdate,
  });

  initEvents();
  await initAuth();

  const openedDeepLink = await openFromDeepLink();
  if (!openedDeepLink) {
    await loadFeed();
  }
});
