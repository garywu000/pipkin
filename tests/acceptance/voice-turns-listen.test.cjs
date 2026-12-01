"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDetector, DEFAULTS } = require("../../dist/voice-turns.js");

const CHUNK_MS = 42;

function settledListenDetector(options) {
  const d = createDetector(options);
  d.reset("listen");
  for (let i = 0; i < 200; i++) {
    d.push(0, CHUNK_MS);
  }
  d.reset("listen");
  return d;
}

test("AC2: 3 loud chunks after silence -> start (preRollChunks <= 8), 300 ms quiet -> speculate, 600 ms quiet -> end", () => {
  const d = settledListenDetector();

  // Feed plenty of silence (> preRoll).
  for (let i = 0; i < 20; i++) {
    assert.equal(d.push(0.001, CHUNK_MS), null);
  }
  assert.equal(d.state.inUtterance, false);

  // 3 consecutive loud chunks trigger start with preRollChunks capped at preRoll (8).
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  const startEv = d.push(0.05, CHUNK_MS);
  assert.deepEqual(startEv, { type: "start", preRollChunks: DEFAULTS.preRoll });
  assert.equal(d.state.inUtterance, true);

  // Quiet stretch: 7 * 42 = 294 ms (< 300), 8 * 42 = 336 ms (>= 300) -> speculate once.
  for (let i = 0; i < 7; i++) {
    assert.equal(d.push(0.001, CHUNK_MS), null);
  }
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "speculate" });

  // Remaining quiet chunks until 600 ms: 14 * 42 = 588 ms (< 600), 15 * 42 = 630 ms (>= 600) -> end.
  for (let i = 0; i < 6; i++) {
    assert.equal(d.push(0.001, CHUNK_MS), null);
  }
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "end", reason: "quiet" });
  assert.equal(d.state.inUtterance, false);
  assert.equal(d.state.mode, "listen");
});

test("AC2: utterances >= 2.5 s require 750 ms quiet to end instead of 600 ms", () => {
  const d = settledListenDetector();

  // Start utterance immediately (0 quiet chunks) and sustain speech past 2500 ms.
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 3 });

  // 60 more loud chunks -> 63 * 42 = 2646 ms >= 2500 ms.
  for (let i = 0; i < 60; i++) {
    assert.equal(d.push(0.05, CHUNK_MS), null);
  }
  assert.ok(d.state.utteranceMs >= DEFAULTS.longUtteranceMs);

  // Quiet chunks: speculate at 8th (336 ms), must NOT end at 15th (630 ms) or 17th (714 ms), ends at 18th (756 ms).
  const events = [];
  for (let i = 1; i <= 18; i++) {
    const ev = d.push(0.001, CHUNK_MS);
    if (ev) events.push({ chunk: i, ev });
  }

  assert.deepEqual(events, [
    { chunk: 8, ev: { type: "speculate" } },
    { chunk: 18, ev: { type: "end", reason: "quiet" } },
  ]);
  assert.equal(d.state.inUtterance, false);
});

test("exact longUtteranceMs boundary (2500 ms) switches from endMs (600) to endLongMs (750)", () => {
  const d = settledListenDetector();

  // Using 50 ms chunks: 3 loud chunks to start (150 ms) + 47 loud chunks = 2500 ms exact.
  assert.equal(d.push(0.05, 50), null);
  assert.equal(d.push(0.05, 50), null);
  assert.deepEqual(d.push(0.05, 50), { type: "start", preRollChunks: 3 });
  assert.equal(d.state.utteranceMs, 150);

  for (let i = 0; i < 47; i++) {
    assert.equal(d.push(0.05, 50), null);
  }
  assert.equal(d.state.utteranceMs, 2500);

  // 6 quiet chunks = 300 ms -> speculate.
  for (let i = 0; i < 5; i++) assert.equal(d.push(0, 50), null);
  assert.deepEqual(d.push(0, 50), { type: "speculate" });

  // 12 quiet chunks = 600 ms -> still in utterance (endLongMs = 750 applies).
  for (let i = 0; i < 8; i++) assert.equal(d.push(0, 50), null);
  assert.equal(d.state.inUtterance, true);

  // 15th quiet chunk = 750 ms -> end.
  assert.deepEqual(d.push(0, 50), { type: "end", reason: "quiet" });
  assert.equal(d.state.inUtterance, false);
});

test("preRollChunks equals min(preRoll, chunks pushed since last reset or end)", () => {
  const d = settledListenDetector();

  // 0 preceding quiet chunks + 3 loud = 3.
  d.push(0.05, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 3 });

  // End the utterance via quiet.
  let ended = false;
  for (let i = 0; i < 20; i++) {
    if (d.push(0, CHUNK_MS)?.type === "end") {
      ended = true;
      break;
    }
  }
  assert.equal(ended, true);

  // Immediately after end, the chunk count must have reset: 2 quiet + 3 loud = 5.
  d.push(0, CHUNK_MS);
  d.push(0, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 5 });

  // After reset, 12 quiet + 3 loud -> capped at preRoll (8).
  d.reset("listen");
  for (let i = 0; i < 12; i++) d.push(0, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 8 });
});

test("start requires consecutive loud chunks; any quiet chunk resets the start counter", () => {
  const d = settledListenDetector();

  // 2 loud, 1 quiet, 2 loud, 1 quiet -> never starts.
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.005, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.005, CHUNK_MS), null);
  assert.equal(d.state.inUtterance, false);

  // Now 3 consecutive loud chunks -> starts with preRollChunks = min(8, 9) = 8.
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 8 });
});

test("adaptive noise floor follows exact formula, respects minFloor, and raises startAt and keepAt", () => {
  const d = settledListenDetector();
  assert.equal(d.state.floor, DEFAULTS.minFloor);

  // Floor never drops below minFloor on silence.
  d.push(0, CHUNK_MS);
  assert.equal(d.state.floor, DEFAULTS.minFloor);

  // Exact 1-step adaptation: floor = max(0.002, 0.002 * 0.95 + 0.01 * 0.05) = 0.0024.
  d.push(0.01, CHUNK_MS);
  assert.ok(Math.abs(d.state.floor - 0.0024) < 1e-12);

  // Loud chunks (>= startAt) do NOT adapt the floor.
  const beforeLoud = d.state.floor;
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.state.floor, beforeLoud);
  d.reset("listen");

  // Raise floor with steady ambient noise (0.01 < startAt throughout).
  for (let i = 0; i < 80; i++) {
    assert.equal(d.push(0.01, CHUNK_MS), null);
  }
  const elevatedFloor = d.state.floor;
  const startAt = Math.max(DEFAULTS.startMin, elevatedFloor * DEFAULTS.startFloorK);
  const keepAt = Math.max(DEFAULTS.keepMin, elevatedFloor * DEFAULTS.keepFloorK);
  assert.ok(startAt > DEFAULTS.startMin * 2, "startAt should scale with elevated floor");
  assert.ok(keepAt > DEFAULTS.keepMin * 1.5, "keepAt should scale with elevated floor");

  // Signal above startMin (0.012) but below adapted startAt must NOT start an utterance.
  for (let i = 0; i < 5; i++) {
    assert.equal(d.push(startAt - 0.002, CHUNK_MS), null);
  }
  assert.equal(d.state.inUtterance, false);

  // Signal above adapted startAt starts an utterance.
  const freshStartAt = Math.max(DEFAULTS.startMin, d.state.floor * DEFAULTS.startFloorK);
  const freshKeepAt = Math.max(DEFAULTS.keepMin, d.state.floor * DEFAULTS.keepFloorK);
  d.push(freshStartAt + 0.002, CHUNK_MS);
  d.push(freshStartAt + 0.002, CHUNK_MS);
  assert.equal(d.push(freshStartAt + 0.002, CHUNK_MS)?.type, "start");

  // Hysteresis: level between keepAt and startAt keeps utterance alive (quietMs === 0).
  const midLevel = (freshKeepAt + freshStartAt) / 2;
  d.push(0, CHUNK_MS);
  assert.equal(d.state.quietMs, CHUNK_MS);
  assert.equal(d.push(midLevel, CHUNK_MS), null);
  assert.equal(d.state.quietMs, 0);

  // Level just below keepAt counts as quiet.
  assert.equal(d.push(freshKeepAt - 0.001, CHUNK_MS), null);
  assert.equal(d.state.quietMs, CHUNK_MS);
});

test("exact startMin (0.012) and keepMin (0.008) inclusive boundaries", () => {
  const d = settledListenDetector();

  // Just below startMin does not start.
  for (let i = 0; i < 5; i++) {
    assert.equal(d.push(0.0119, CHUNK_MS), null);
  }
  assert.equal(d.state.inUtterance, false);

  // Reset floor back to minFloor and push exact startMin (0.012).
  const d2 = settledListenDetector();
  assert.equal(d2.push(0.012, CHUNK_MS), null);
  assert.equal(d2.push(0.012, CHUNK_MS), null);
  assert.deepEqual(d2.push(0.012, CHUNK_MS), { type: "start", preRollChunks: 3 });

  // Inside utterance: exact keepMin (0.008) is loud (quietMs stays 0), 0.0079 is quiet.
  assert.equal(d2.push(0.0079, CHUNK_MS), null);
  assert.equal(d2.state.quietMs, CHUNK_MS);
  assert.equal(d2.push(0.008, CHUNK_MS), null);
  assert.equal(d2.state.quietMs, 0);
});

test("resume fires only after speculate, resets quietMs, and allows a later speculate", () => {
  const d = settledListenDetector();

  // Start utterance.
  d.push(0.05, CHUNK_MS);
  d.push(0.05, CHUNK_MS);
  assert.equal(d.push(0.05, CHUNK_MS)?.type, "start");

  // Brief quiet (< 300 ms) followed by speech must NOT emit resume.
  for (let i = 0; i < 4; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.equal(d.state.quietMs, 4 * CHUNK_MS);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.state.quietMs, 0);

  // Quiet >= 300 ms -> speculate.
  for (let i = 0; i < 7; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "speculate" });

  // Loud chunk after speculate -> resume, quietMs resets to 0.
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "resume" });
  assert.equal(d.state.quietMs, 0);

  // Another loud chunk does NOT emit resume again.
  assert.equal(d.push(0.05, CHUNK_MS), null);

  // Second quiet stretch -> speculate fires again, then end.
  for (let i = 0; i < 7; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "speculate" });
  for (let i = 0; i < 6; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "end", reason: "quiet" });
});

test("when speculate and end are both due on the same chunk, end is returned", () => {
  // Case 1: single long quiet chunk jumps over both speculateMs (300) and endMs (600).
  const d1 = settledListenDetector();
  d1.push(0.05, CHUNK_MS);
  d1.push(0.05, CHUNK_MS);
  assert.equal(d1.push(0.05, CHUNK_MS)?.type, "start");
  assert.deepEqual(d1.push(0, 700), { type: "end", reason: "quiet" });
  assert.equal(d1.state.inUtterance, false);

  // Case 2: custom options with speculateMs === endMs.
  const d2 = settledListenDetector({ speculateMs: 300, endMs: 300 });
  d2.push(0.05, CHUNK_MS);
  d2.push(0.05, CHUNK_MS);
  assert.equal(d2.push(0.05, CHUNK_MS)?.type, "start");
  for (let i = 0; i < 7; i++) assert.equal(d2.push(0, CHUNK_MS), null);
  assert.deepEqual(d2.push(0, CHUNK_MS), { type: "end", reason: "quiet" });
});

test("maxUtteranceMs (30000 ms) ends continuous speech with reason 'max'", () => {
  const d = settledListenDetector();

  // Continuous loud 42 ms chunks: 714 * 42 = 29988 ms (< 30000), 715 * 42 = 30030 ms (>= 30000).
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.equal(d.push(0.05, CHUNK_MS), null);
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "start", preRollChunks: 3 });

  for (let i = 4; i <= 714; i++) {
    assert.equal(d.push(0.05, CHUNK_MS), null, `unexpected event at chunk ${i}`);
  }
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "end", reason: "max" });
  assert.equal(d.state.inUtterance, false);
  assert.equal(d.state.mode, "listen");
});

test("custom maxUtteranceMs override ends utterance at configured duration", () => {
  const d = settledListenDetector({ maxUtteranceMs: 500 });
  d.push(0.05, 100);
  d.push(0.05, 100);
  assert.deepEqual(d.push(0.05, 100), { type: "start", preRollChunks: 3 }); // 300 ms
  assert.equal(d.push(0.05, 100), null); // 400 ms
  assert.deepEqual(d.push(0.05, 100), { type: "end", reason: "max" }); // 500 ms
});
