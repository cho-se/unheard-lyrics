const META_TAG_RE = /^\[(ti|ar|al|by|offset):\s*(.*?)\s*\]$/i;
const LEADING_SQUARE_TAGS_RE = /^(?:\s*\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\])+/;
const SINGLE_SQUARE_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const ANGLE_TIME_TEST_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/;
const ANY_INLINE_WORD_TAG_RE = /[<[](\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?[>\]]/g;

function parseTimeParts(minStr, secStr, fracStr, offsetMs = 0) {
  const mins = Number(minStr);
  const secs = Number(secStr);
  const frac = fracStr ? Number(String(fracStr).padEnd(3, "0").slice(0, 3)) / 1000 : 0;
  return Math.max(0, mins * 60 + secs + frac - offsetMs / 1000);
}

export function formatTimeTag(seconds, angle = false) {
  const clamped = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(clamped / 60);
  const secs = Math.floor(clamped % 60);
  const hundredths = Math.floor((clamped - Math.floor(clamped)) * 100);
  const inner = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(hundredths).padStart(2, "0")}`;
  return angle ? `<${inner}>` : `[${inner}]`;
}

export function detectLrcContent(text) {
  if (typeof text !== "string") return false;
  return /[<[]\d{1,3}:\d{2}(?:[.:]\d{1,3})?[>\]]/.test(text);
}

export function detectEnhancedLrcContent(text) {
  if (typeof text !== "string") return false;
  if (ANGLE_TIME_TEST_RE.test(text)) return true;
  // Check inline [mm:ss.xx] appearing after word text on the same line
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    const body = line.replace(LEADING_SQUARE_TAGS_RE, "");
    if (/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(body)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses word tokens from a line body containing `<mm:ss.xx>Word` or inline `[mm:ss.xx]Word`.
 * Supports leading text before the first inline timestamp by binding it to `lineStartTime`.
 */
function parseInlineWords(bodyText, lineStartTime, offsetMs) {
  const tagMatches = [...bodyText.matchAll(ANY_INLINE_WORD_TAG_RE)];
  if (tagMatches.length === 0) return null;

  const words = [];

  // Variant: `[00:12.00] FirstWord <00:12.45>SecondWord`
  const prefixText = bodyText.slice(0, tagMatches[0].index);
  if (prefixText.trim().length > 0) {
    words.push({
      startTime: lineStartTime,
      endTime: lineStartTime + 0.4,
      timeTag: formatTimeTag(lineStartTime, true),
      text: prefixText.replace(/^\s+/, ""),
    });
  }

  for (let i = 0; i < tagMatches.length; i++) {
    const m = tagMatches[i];
    const wordStart = parseTimeParts(m[1], m[2], m[3], offsetMs);
    const sliceStart = m.index + m[0].length;
    const sliceEnd = i + 1 < tagMatches.length ? tagMatches[i + 1].index : bodyText.length;
    const segment = bodyText.slice(sliceStart, sliceEnd);

    // Trailing end-of-line timestamp e.g. `<00:15.20>` with empty text sets previous word's exact endTime!
    if (!segment.trim()) {
      if (words.length > 0) {
        words[words.length - 1].endTime = Math.max(
          words[words.length - 1].startTime + 0.05,
          wordStart
        );
        words[words.length - 1]._explicitEnd = true;
      }
      continue;
    }

    words.push({
      startTime: wordStart,
      endTime: wordStart + 0.4,
      timeTag: formatTimeTag(wordStart, true),
      text: segment,
    });
  }

  if (words.length === 0) return null;

  // Compute sequential word endTimes
  for (let i = 0; i < words.length - 1; i++) {
    if (!words[i]._explicitEnd) {
      words[i].endTime = Math.max(words[i].startTime + 0.06, words[i + 1].startTime);
    }
  }

  return words;
}

/**
 * Parses standard .lrc, Enhanced word-by-word .lrc (<mm:ss.xx> and inline [mm:ss.xx]), and plain .txt.
 */
export function parseLyrics(content, declaredFormat = "lrc") {
  const rawLines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const meta = { title: "", artist: "", album: "", offsetMs: 0 };
  const timedLines = [];
  const plainLines = [];
  let hasWordSync = false;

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

    const leadingBlockMatch = raw.match(LEADING_SQUARE_TAGS_RE);
    const leadingTags = leadingBlockMatch
      ? [...leadingBlockMatch[0].matchAll(SINGLE_SQUARE_TIME_RE)]
      : [];
    const bodyAfterLeading = leadingBlockMatch
      ? raw.slice(leadingBlockMatch[0].length)
      : raw;

    const inlineHasTags = /[<[]\d{1,3}:\d{2}(?:[.:]\d{1,3})?[>\]]/.test(bodyAfterLeading);

    if (leadingTags.length > 0) {
      // Multi-timestamp chorus e.g. `[00:10.00][00:40.00] Chorus` OR single `[00:10.00] ...`
      for (const lt of leadingTags) {
        const lineStart = parseTimeParts(lt[1], lt[2], lt[3], meta.offsetMs);
        const words = inlineHasTags && leadingTags.length === 1
          ? parseInlineWords(bodyAfterLeading, lineStart, meta.offsetMs)
          : null;

        if (words && words.length > 0) {
          hasWordSync = true;
          const cleanText = words.map((w) => w.text).join("").replace(/\s+/g, " ").trim();
          const effectiveStart = Math.min(lineStart, words[0].startTime);
          timedLines.push({
            time: effectiveStart,
            timeTag: formatTimeTag(effectiveStart, false),
            text: cleanText,
            words,
          });
        } else {
          const cleanText = bodyAfterLeading.replace(ANY_INLINE_WORD_TAG_RE, "").trim();
          timedLines.push({
            time: lineStart,
            timeTag: formatTimeTag(lineStart, false),
            text: cleanText,
            words: null,
          });
        }
      }
    } else if (inlineHasTags) {
      // Pure angle-bracket line without leading [mm:ss.xx]: `<00:12.00>Word1 <00:12.50>Word2`
      const firstTag = bodyAfterLeading.match(/[<[](\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?[>\]]/);
      const lineStart = firstTag
        ? parseTimeParts(firstTag[1], firstTag[2], firstTag[3], meta.offsetMs)
        : 0;
      const words = parseInlineWords(bodyAfterLeading, lineStart, meta.offsetMs);
      if (words && words.length > 0) {
        hasWordSync = true;
        const cleanText = words.map((w) => w.text).join("").replace(/\s+/g, " ").trim();
        timedLines.push({
          time: words[0].startTime,
          timeTag: formatTimeTag(words[0].startTime, false),
          text: cleanText,
          words,
        });
      }
    } else {
      plainLines.push({
        time: null,
        timeTag: "",
        text: raw,
        words: null,
      });
    }
  }

  if (timedLines.length > 0 && declaredFormat !== "force-txt") {
    timedLines.sort((a, b) => a.time - b.time);

    // Finalize last word endTime on each word-synced line using next line's start time
    for (let i = 0; i < timedLines.length; i++) {
      const words = timedLines[i].words;
      if (words && words.length > 0) {
        const lastWord = words[words.length - 1];
        if (!lastWord._explicitEnd) {
          const nextLineTime = i + 1 < timedLines.length ? timedLines[i + 1].time : null;
          if (nextLineTime !== null && nextLineTime > lastWord.startTime) {
            lastWord.endTime = Math.min(
              lastWord.startTime + 2.2,
              Math.max(lastWord.startTime + 0.22, nextLineTime - 0.04)
            );
          } else {
            lastWord.endTime = lastWord.startTime + 1.1;
          }
        }
      }
    }

    return {
      isSynced: true,
      isWordSynced: hasWordSync,
      meta,
      lines: timedLines,
    };
  }

  return {
    isSynced: false,
    isWordSynced: false,
    meta,
    lines: plainLines,
  };
}

/**
 * Binary search for active synced line index at `currentTimeSec` (with 60ms perceptual lead).
 */
export function findActiveLineIndex(lines, currentTimeSec) {
  if (!Array.isArray(lines) || lines.length === 0) return -1;
  const target = currentTimeSec + 0.06;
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
    .map((line) =>
      line
        .replace(ANY_INLINE_WORD_TAG_RE, "")
        .replace(/\s{2,}/g, " ")
        .trim()
    )
    .join("\n")
    .trim();
}
