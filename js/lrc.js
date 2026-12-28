const META_TAG_RE = /^\[(ti|ar|al|by|offset):\s*(.*?)\s*\]$/i;
const TIME_TAG_GLOBAL_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function formatTimeTag(seconds) {
  const clamped = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const hundredths = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `[${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}]`;
}

export function detectLrcContent(text) {
  if (typeof text !== "string") return false;
  return /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(text);
}

/**
 * Parses .lrc or plain .txt content into structured lines and optional metadata.
 */
export function parseLyrics(content, declaredFormat = "lrc") {
  const rawLines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const meta = { title: "", artist: "", album: "", offsetMs: 0 };
  const timedLines = [];
  const plainLines = [];

  for (const raw of rawLines) {
    const trimmed = raw.trim();
    const metaMatch = trimmed.match(META_TAG_RE);
    if (metaMatch) {
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2];
      if (key === "ti") meta.title = val;
      else if (key === "ar") meta.artist = val;
      else if (key === "al") meta.album = val;
      else if (key === "offset") meta.offsetMs = Number(val) || 0;
      continue;
    }

    const matches = [...raw.matchAll(TIME_TAG_GLOBAL_RE)];
    if (matches.length > 0) {
      const lyricText = raw.replace(TIME_TAG_GLOBAL_RE, "").trim();
      for (const m of matches) {
        const mins = Number(m[1]);
        const secs = Number(m[2]);
        let frac = 0;
        if (m[3]) {
          frac = Number(m[3].padEnd(3, "0").slice(0, 3)) / 1000;
        }
        const totalSec = Math.max(0, mins * 60 + secs + frac - meta.offsetMs / 1000);
        timedLines.push({
          time: totalSec,
          timeTag: formatTimeTag(totalSec),
          text: lyricText,
        });
      }
    } else {
      plainLines.push({
        time: null,
        timeTag: "",
        text: raw,
      });
    }
  }

  if (timedLines.length > 0 && declaredFormat !== "force-txt") {
    timedLines.sort((a, b) => a.time - b.time);
    return {
      isSynced: true,
      meta,
      lines: timedLines,
    };
  }

  return {
    isSynced: false,
    meta,
    lines: plainLines,
  };
}

/**
 * Binary search for active synced line index at `currentTimeSec` (with 120ms vocal lead).
 */
export function findActiveLineIndex(lines, currentTimeSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  const target = currentTimeSec + 0.12;
  if (lines[0].time === null || target < lines[0].time) return -1;

  let lo = 0;
  let hi = lines.length - 1;
  let ans = 0;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return ans;
}

export function stripLrcTimestamps(content) {
  return String(content || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !META_TAG_RE.test(line.trim()))
    .map((line) => line.replace(TIME_TAG_GLOBAL_RE, "").trim())
    .join("\n")
    .trim();
}
