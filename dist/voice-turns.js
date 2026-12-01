(function (root) {
  "use strict";

  const DEFAULTS = Object.freeze({
    startChunks: 3,
    preRoll: 8,
    speculateMs: 300,
    endMs: 600,
    endLongMs: 750,
    longUtteranceMs: 2500,
    maxUtteranceMs: 30000,
    minFloor: 0.002,
    startFloorK: 3.5,
    startMin: 0.012,
    keepFloorK: 2,
    keepMin: 0.008,
    bargeMs: 220,
    duckMs: 120,
    verifyMs: 160,
    verifyLoudFraction: 0.6,
    bargePreRoll: 4,
    bargeBlindMs: 300,
    bargeStartK: 1.8,
    bargeBlindK: 2.5,
    echoMargin: 2.2,
    echoRatioInit: 0.6,
    echoRatioMax: 3,
  });

  function createDetector(options) {
    const config = { ...DEFAULTS, ...options };
    let mode = "off";
    let floor = config.minFloor;
    let echoRatio = Math.min(config.echoRatioInit, config.echoRatioMax);
    let inUtterance = false;
    let utteranceMs = 0;
    let quietMs = 0;
    let speculated = false;
    const recent = [];
    let loudChunks = 0;
    let bargeRun = null;
    let verify = null;

    function reset(nextMode) {
      if (nextMode !== "listen" && nextMode !== "barge" && nextMode !== "off") {
        throw new TypeError("Invalid voice detector mode");
      }
      mode = nextMode;
      inUtterance = false;
      utteranceMs = 0;
      quietMs = 0;
      speculated = false;
      recent.length = 0;
      loudChunks = 0;
      bargeRun = null;
      verify = null;
    }

    function remember(chunkMs, limit) {
      recent.push(chunkMs);
      if (recent.length > limit) recent.shift();
    }

    function recentMs() {
      return recent.reduce((total, duration) => total + duration, 0);
    }

    function begin(type, preRollChunks, duration) {
      reset("listen");
      inUtterance = true;
      utteranceMs = duration;
      return { type, preRollChunks };
    }

    function pushUtterance(rms, chunkMs) {
      utteranceMs += chunkMs;
      const keepAt = Math.max(config.keepMin, floor * config.keepFloorK);
      const quiet = rms < keepAt;
      quietMs = quiet ? quietMs + chunkMs : 0;
      const endAt = utteranceMs < config.longUtteranceMs ? config.endMs : config.endLongMs;
      if (utteranceMs >= config.maxUtteranceMs || quietMs >= endAt) {
        const reason = utteranceMs >= config.maxUtteranceMs ? "max" : "quiet";
        reset("listen");
        return { type: "end", reason };
      }
      if (!quiet && speculated) {
        speculated = false;
        return { type: "resume" };
      }
      if (quiet && !speculated && quietMs >= config.speculateMs) {
        speculated = true;
        return { type: "speculate" };
      }
      return null;
    }

    function pushBarge(rms, chunkMs, playbackRms, startAt) {
      const bargeAt = playbackRms === null
        ? startAt * config.bargeBlindK
        : Math.max(
          startAt * config.bargeStartK,
          playbackRms * echoRatio * config.echoMargin + floor * 2,
        );
      const loud = rms >= bargeAt;
      if (loud && !bargeRun) {
        bargeRun = { chunks: recent.length, durationMs: recentMs(), loudMs: 0 };
      }
      remember(chunkMs, config.bargePreRoll);

      // Confirm against the current, ducked playback level without learning from it.
      if (verify) {
        bargeRun.chunks += 1;
        bargeRun.durationMs += chunkMs;
        verify.elapsedMs += chunkMs;
        if (loud) verify.loudMs += chunkMs;
        if (verify.elapsedMs < config.verifyMs) return null;
        if (verify.loudMs >= config.verifyMs * config.verifyLoudFraction) {
          return begin("barge", bargeRun.chunks, bargeRun.durationMs);
        }
        verify = null;
        bargeRun = null;
        return { type: "restore" };
      }

      if (!loud) {
        // Sub-threshold audio can teach us the speaker leakage into the mic.
        if (playbackRms > 0.01) {
          echoRatio = Math.min(config.echoRatioMax, Math.max(echoRatio * 0.98, rms / playbackRms));
        }
        bargeRun = null;
        return null;
      }

      bargeRun.chunks += 1;
      bargeRun.durationMs += chunkMs;
      bargeRun.loudMs += chunkMs;
      if (playbackRms > 0) {
        if (bargeRun.loudMs < config.duckMs) return null;
        verify = { elapsedMs: 0, loudMs: 0 };
        return { type: "duck" };
      }
      const directMs = playbackRms === null ? config.bargeBlindMs : config.bargeMs;
      if (bargeRun.loudMs < directMs) return null;
      return begin("barge", bargeRun.chunks, bargeRun.durationMs);
    }

    function push(rms, chunkMs, playbackRms = null) {
      if (mode === "off") return null;
      if (inUtterance) return pushUtterance(rms, chunkMs);
      const startAt = Math.max(config.startMin, floor * config.startFloorK);
      if (mode === "barge") return pushBarge(rms, chunkMs, playbackRms, startAt);

      remember(chunkMs, config.preRoll);
      if (rms < startAt) {
        floor = Math.max(config.minFloor, floor * 0.95 + rms * 0.05);
        loudChunks = 0;
        return null;
      }
      loudChunks += 1;
      if (loudChunks < config.startChunks) return null;
      return begin("start", recent.length, recentMs());
    }

    return {
      push,
      reset,
      get state() {
        return { mode, inUtterance, floor, echoRatio, quietMs, utteranceMs };
      },
    };
  }

  const ABBREVIATIONS = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|No|Fig|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec|[A-Za-z]|e\.g|i\.e|a\.m|p\.m|U\.S|U\.K)\.$/i;
  const MAX_SPEECH_LENGTH = 500;

  function speechChunks(text, finished, { first = false } = {}) {
    if (!text.trim()) return [];
    const chunks = [];
    let offset = 0;
    while (offset < text.length) {
      // One extra code unit lets us check whitespace and surrogate pairs at the limit.
      const rest = text.slice(offset, offset + MAX_SPEECH_LENGTH + 1);
      const boundary = first && offset === 0
        ? /[.!?](?=\s|$)|[。！？]|[,;:—](?=\s)| –(?=\s)/g
        : /[.!?](?=\s|$)|[。！？]/g;
      let length = 0;
      let match;
      while ((match = boundary.exec(rest))) {
        const end = boundary.lastIndex;
        if (!finished && end === rest.length) break;
        if (/^[,;:— ]/.test(match[0]) && match.index < 24) continue;
        // Judge abbreviations with the text before this chunk too, so a forced split inside a word can't make
        // its tail look like an initial ("…aaBC." is not "C.").
        if (match[0] === "." && ABBREVIATIONS.test(text.slice(Math.max(0, offset - 12), offset + end))) continue;
        length = end;
        break;
      }
      if (rest.length > MAX_SPEECH_LENGTH && (!length || length > MAX_SPEECH_LENGTH)) {
        const space = rest.lastIndexOf(" ", MAX_SPEECH_LENGTH);
        length = space > 100 ? space : MAX_SPEECH_LENGTH;
        if (/[\uD800-\uDBFF]/.test(rest[length - 1]) && /[\uDC00-\uDFFF]/.test(rest[length])) {
          length -= 1;
        }
      }
      if (!length && finished) length = rest.length;
      if (!length) break;
      chunks.push(rest.slice(0, length));
      offset += length;
    }
    return chunks;
  }

  const api = { createDetector, speechChunks, DEFAULTS };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PipkinVoiceTurns = api;
})(typeof self !== "undefined" ? self : globalThis);
