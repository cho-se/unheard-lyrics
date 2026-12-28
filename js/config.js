export const API_BASE_URL = "https://unheard-api.chose-idgf.workers.dev";

export const STORAGE_TOKEN_KEY = "unheard_token";
export const STORAGE_LANG_KEY = "unheard_lang";
export const STORAGE_SHADER_KEY = "unheard_lyrics_shader";

export const ECOSYSTEM_LINKS = Object.freeze({
  unheard: "https://cho-se.github.io/unheard/",
  unwritten: "https://cho-se.github.io/unwritten/",
  githubRepo: "https://github.com/cho-se/unheard-lyrics",
});

export const AVATAR_PRESETS = Object.freeze([
  { id: "star-guitar", src: "./assets/avatars/star-guitar.svg", labelKey: "avatarStarGuitar" },
  { id: "vinyl", src: "./assets/avatars/vinyl.svg", labelKey: "avatarVinyl" },
  { id: "cassette", src: "./assets/avatars/cassette.svg", labelKey: "avatarCassette" },
  { id: "headphones", src: "./assets/avatars/headphones.svg", labelKey: "avatarHeadphones" },
  { id: "waveform", src: "./assets/avatars/waveform.svg", labelKey: "avatarWaveform" },
  { id: "note", src: "./assets/avatars/note.svg", labelKey: "avatarNote" },
]);

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * Extracts an 11-character YouTube video/track ID from any YouTube or YouTube Music URL,
 * or returns the trimmed ID directly if it already matches 11 valid characters.
 */
export function extractYoutubeId(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (YT_ID_RE.test(trimmed)) return trimmed;

  const withProto = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(?:www\.|music\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(trimmed)
    ? `https://${trimmed}`
    : null;

  if (!withProto) return null;

  try {
    const u = new URL(withProto);
    const host = u.hostname.replace(/^www\./i, "").toLowerCase();

    if (host === "youtu.be") {
      const seg = u.pathname.split("/").filter(Boolean)[0] || "";
      return YT_ID_RE.test(seg) ? seg : null;
    }

    if (
      host === "youtube.com" ||
      host === "music.youtube.com" ||
      host === "m.youtube.com" ||
      host === "youtube-nocookie.com"
    ) {
      const v = u.searchParams.get("v");
      if (v && YT_ID_RE.test(v)) return v;

      const parts = u.pathname.split("/").filter(Boolean);
      if (
        (parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live" || parts[0] === "v") &&
        parts[1] &&
        YT_ID_RE.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function getThumbUrl(trackId) {
  if (!trackId || !YT_ID_RE.test(trackId)) {
    return "./assets/brand/unheard-icon-mono.png";
  }
  return `${API_BASE_URL}/api/thumb/${encodeURIComponent(trackId)}`;
}

export function resolveAvatarSrc(avatarUrl, bustCache = false) {
  if (!avatarUrl) {
    return "./assets/avatars/star-guitar.svg";
  }
  const presetPrefix = "https://cho-se.github.io/unheard/assets/avatars/";
  if (avatarUrl.startsWith(presetPrefix)) {
    const file = avatarUrl.slice(presetPrefix.length);
    return `./assets/avatars/${file}`;
  }
  if (bustCache && avatarUrl.startsWith("http")) {
    const sep = avatarUrl.includes("?") ? "&" : "?";
    return `${avatarUrl}${sep}v=${Date.now()}`;
  }
  return avatarUrl;
}
