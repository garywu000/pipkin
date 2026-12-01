"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDetector, DEFAULTS } = require("../../dist/voice-turns.js");

const CHUNK_MS = 42;

function settledBargeDetector(options) {
  const d = createDetector(options);
  d.reset("listen");
  for (let i = 0; i < 200; i++) {
    d.push(0, CHUNK_MS);
  }
  d.reset("barge");
  return d;
}

test("AC3: sustained echo (0.5 * p) for 2 s emits no barge and no duck after first 100 ms", () => {
  const d = settledBargeDetector();
  const p = 0.1;
  const echo = 0.5 * p;

  // 48 chunks * 42 ms = 2016 ms (> 2 s).
  for (let i = 0; i < 48; i++) {
    const elapsedMs = (i + 1) * CHUNK_MS;
    const ev = d.push(echo, CHUNK_MS, p);
    if (elapsedMs > 100) {
      assert.equal(ev, null, `unexpected ${ev?.type} at ${elapsedMs} ms during echo`);
    }
  }

  assert.equal(d.state.mode, "barge");
  assert.equal(d.state.inUtterance, false);
  assert.ok(Math.abs(d.state.echoRatio - 0.5) < 0.02, `expected echoRatio ~0.5, got ${d.state.echoRatio}`);
});

test("AC3: voice >= 3x learned echo -> duck (~120 ms), stays loud with 12% playback -> barge -> listen utterance", () => {
  const d = settledBargeDetector();
  const p = 0.1;
  const echo = 0.5 * p;

  // Learn echo for 2 s (48 chunks).
  for (let i = 0; i < 48; i++) {
    assert.equal(d.push(echo, CHUNK_MS, p), null);
  }
  const learnedEchoRatio = d.state.echoRatio;
  const learnedEchoLevel = learnedEchoRatio * p;
  const voiceRms = learnedEchoLevel * 3.2;

  // Loud user voice: 2 chunks = 84 ms (< 120), 3rd chunk = 126 ms (>= 120) -> duck.
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.deepEqual(d.push(voiceRms, CHUNK_MS, p), { type: "duck" });
  assert.equal(d.state.mode, "barge");

  // Caller lowers playback to 12%; voice stays loud through verifyMs (160 ms -> 4 * 42 = 168 ms).
  const duckedPlayback = p * 0.12;
  const echoBeforeVerify = d.state.echoRatio;
  for (let i = 0; i < 3; i++) {
    assert.equal(d.push(voiceRms, CHUNK_MS, duckedPlayback), null);
    assert.equal(d.state.echoRatio, echoBeforeVerify, "echo learning must pause during verify");
  }
  const bargeEv = d.push(voiceRms, CHUNK_MS, duckedPlayback);
  // preRollChunks = min(48 + 3 + 4, bargePreRoll(4) + 3 + 4) = 11.
  assert.deepEqual(bargeEv, { type: "barge", preRollChunks: 11 });

  // After barge, detector is in listen mode inside an utterance with utteranceMs = n * chunkMs.
  assert.equal(d.state.mode, "listen");
  assert.equal(d.state.inUtterance, true);
  assert.equal(d.state.utteranceMs, 11 * CHUNK_MS);

  // Continuing to push in the transitioned listen mode produces speculate -> resume -> end.
  for (let i = 0; i < 7; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "speculate" });
  assert.deepEqual(d.push(0.05, CHUNK_MS), { type: "resume" });
  for (let i = 0; i < 7; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "speculate" });
  for (let i = 0; i < 6; i++) assert.equal(d.push(0.001, CHUNK_MS), null);
  assert.deepEqual(d.push(0.001, CHUNK_MS), { type: "end", reason: "quiet" });
  assert.equal(d.state.inUtterance, false);
});

test("AC3: after duck, mic falling back to echo level during verify emits restore and continues barge", () => {
  const d = settledBargeDetector();
  const p = 0.1;
  const echo = 0.5 * p;

  for (let i = 0; i < 48; i++) {
    assert.equal(d.push(echo, CHUNK_MS, p), null);
  }

  // Trigger duck with loud voice.
  const voiceRms = 0.2;
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.deepEqual(d.push(voiceRms, CHUNK_MS, p), { type: "duck" });

  // Playback ducked to 12% (0.012 > 0.01), mic drops to ducked echo (0.5 * 0.012 = 0.006).
  const duckedPlayback = p * 0.12;
  const duckedEcho = 0.5 * duckedPlayback;
  const echoBeforeVerify = d.state.echoRatio;

  for (let i = 0; i < 3; i++) {
    assert.equal(d.push(duckedEcho, CHUNK_MS, duckedPlayback), null);
    assert.equal(d.state.echoRatio, echoBeforeVerify, "echo learning must pause during verify");
  }
  assert.deepEqual(d.push(duckedEcho, CHUNK_MS, duckedPlayback), { type: "restore" });
  assert.equal(d.state.echoRatio, echoBeforeVerify);
  assert.equal(d.state.mode, "barge");
  assert.equal(d.state.inUtterance, false);

  // Loud run must have been reset: 2 loud chunks do not immediately duck; 3rd does.
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.equal(d.push(voiceRms, CHUNK_MS, p), null);
  assert.deepEqual(d.push(voiceRms, CHUNK_MS, p), { type: "duck" });
});

test("AC3: playbackRms === 0 triggers direct barge after 220 ms without duck", () => {
  const d = settledBargeDetector();

  // 5 * 42 = 210 ms (< 220), 6 * 42 = 252 ms (>= 220).
  for (let i = 0; i < 5; i++) {
    assert.equal(d.push(0.05, CHUNK_MS, 0), null);
  }
  const ev = d.push(0.05, CHUNK_MS, 0);
  assert.deepEqual(ev, { type: "barge", preRollChunks: 6 });
  assert.equal(d.state.mode, "listen");
  assert.equal(d.state.inUtterance, true);
  assert.equal(d.state.utteranceMs, 6 * CHUNK_MS);
});

test("playbackRms === null (and omitted) uses bargeBlindMs (300 ms) and bargeBlindK (2.5)", () => {
  // Threshold difference: at floor=0.002, startAt=0.012:
  // playbackRms=0 -> bargeAt = 0.012 * 1.8 = 0.0216
  // playbackRms=null -> bargeAt = 0.012 * 2.5 = 0.030
  // rms = 0.025 is loud for playbackRms=0, but quiet for playbackRms=null.
  const dNull = settledBargeDetector();
  for (let i = 0; i < 12; i++) {
    assert.equal(dNull.push(0.025, CHUNK_MS, null), null);
  }
  assert.equal(dNull.state.mode, "barge");

  const dZero = settledBargeDetector();
  const zeroEvents = [];
  for (let i = 0; i < 6; i++) {
    const ev = dZero.push(0.025, CHUNK_MS, 0);
    if (ev) zeroEvents.push(ev);
  }
  assert.deepEqual(zeroEvents, [{ type: "barge", preRollChunks: 6 }]);

  // Loud signal (>= 0.030) with omitted playbackRms (defaults to null):
  // 7 * 42 = 294 ms (< 300), 8 * 42 = 336 ms (>= 300) -> direct barge.
  const dBlind = settledBargeDetector();
  for (let i = 0; i < 7; i++) {
    assert.equal(dBlind.push(0.05, CHUNK_MS), null);
  }
  assert.deepEqual(dBlind.push(0.05, CHUNK_MS), { type: "barge", preRollChunks: 8 });
  assert.equal(dBlind.state.mode, "listen");
  assert.equal(dBlind.state.inUtterance, true);
});

test("verify window counts non-contiguous loud chunks and enforces verifyLoudFraction (0.6)", () => {
  // Exact boundary with 16 ms chunks: 10 chunks = 160 ms === verifyMs, 160 * 0.6 = 96 ms (6 chunks).
  function runVerify(loudCount) {
    const d = settledBargeDetector();
    // 3 loud chunks of 42 ms = 126 ms -> duck.
    assert.equal(d.push(0.3, CHUNK_MS, 0.1), null);
    assert.equal(d.push(0.3, CHUNK_MS, 0.1), null);
    assert.deepEqual(d.push(0.3, CHUNK_MS, 0.1), { type: "duck" });

    // Interleave quiet and loud chunks in the 10-chunk (160 ms) verify window.
    let lastEv = null;
    for (let i = 0; i < 10; i++) {
      const isLoud = i < loudCount;
      // Put a quiet chunk first when loudCount < 10 to verify non-contiguous accumulation.
      const rms = (loudCount < 10 && i === 0) ? 0.001 : (isLoud || (loudCount < 10 && i === loudCount)) ? 0.2 : 0.001;
      lastEv = d.push(rms, 16, 0.012);
      if (i < 9) assert.equal(lastEv, null);
    }
    return lastEv;
  }

  // 5 loud chunks = 80 ms < 96 ms -> restore.
  assert.deepEqual(runVerify(5), { type: "restore" });

  // 6 loud chunks = 96 ms === 160 * 0.6 -> barge.
  const confirmEv = runVerify(6);
  assert.equal(confirmEv?.type, "barge");
});

test("barge preRollChunks caps at chunks pushed since last reset and includes bargePreRoll + loud run + verify", () => {
  // Direct barge with plenty of history: 10 quiet + 6 loud -> min(16, 4 + 6) = 10.
  const d1 = settledBargeDetector();
  for (let i = 0; i < 10; i++) assert.equal(d1.push(0.001, CHUNK_MS, 0), null);
  for (let i = 0; i < 5; i++) assert.equal(d1.push(0.05, CHUNK_MS, 0), null);
  assert.deepEqual(d1.push(0.05, CHUNK_MS, 0), { type: "barge", preRollChunks: 10 });
  assert.equal(d1.state.utteranceMs, 10 * CHUNK_MS);

  // Direct barge with less history than bargePreRoll: 2 quiet + 6 loud -> min(8, 4 + 6) = 8.
  const d2 = settledBargeDetector();
  for (let i = 0; i < 2; i++) assert.equal(d2.push(0.001, CHUNK_MS, 0), null);
  for (let i = 0; i < 5; i++) assert.equal(d2.push(0.05, CHUNK_MS, 0), null);
  assert.deepEqual(d2.push(0.05, CHUNK_MS, 0), { type: "barge", preRollChunks: 8 });
  assert.equal(d2.state.utteranceMs, 8 * CHUNK_MS);

  // Duck-and-verify with short history: 1 quiet + 3 duck + 4 verify = 8 chunks < 4 + 7 = 11 -> n = 8.
  const d3 = settledBargeDetector();
  assert.equal(d3.push(0.001, CHUNK_MS, 0.1), null);
  assert.equal(d3.push(0.3, CHUNK_MS, 0.1), null);
  assert.equal(d3.push(0.3, CHUNK_MS, 0.1), null);
  assert.deepEqual(d3.push(0.3, CHUNK_MS, 0.1), { type: "duck" });
  for (let i = 0; i < 3; i++) assert.equal(d3.push(0.3, CHUNK_MS, 0.012), null);
  assert.deepEqual(d3.push(0.3, CHUNK_MS, 0.012), { type: "barge", preRollChunks: 8 });
  assert.equal(d3.state.utteranceMs, 8 * CHUNK_MS);
});

test("quiet chunk outside verify window resets the loud run in barge mode", () => {
  const d = settledBargeDetector();

  // 4 loud chunks (168 ms < 220), then 1 quiet, then 5 loud chunks (210 ms < 220) -> no barge yet.
  for (let i = 0; i < 4; i++) assert.equal(d.push(0.05, CHUNK_MS, 0), null);
  assert.equal(d.push(0.001, CHUNK_MS, 0), null);
  for (let i = 0; i < 5; i++) assert.equal(d.push(0.05, CHUNK_MS, 0), null);
  assert.equal(d.state.mode, "barge");

  // 6th consecutive loud chunk (252 ms >= 220) -> barge!
  // Chunks since reset = 11; bargePreRoll(4) + loudRun(6) = 10 -> preRollChunks = 10.
  assert.deepEqual(d.push(0.05, CHUNK_MS, 0), { type: "barge", preRollChunks: 10 });
});

test("echo learning rules: decays by 0.98, rises to rms/playbackRms, caps at echoRatioMax, skips <= 0.01 or >= bargeAt, never adapts floor", () => {
  const d = settledBargeDetector();
  const initialFloor = d.state.floor;
  assert.equal(d.state.echoRatio, 0.6);

  // playbackRms <= 0.01 (0.01, 0, null): no echo learning.
  d.push(0.001, CHUNK_MS, 0.01);
  assert.equal(d.state.echoRatio, 0.6);
  d.push(0.001, CHUNK_MS, 0);
  assert.equal(d.state.echoRatio, 0.6);
  d.push(0.001, CHUNK_MS, null);
  assert.equal(d.state.echoRatio, 0.6);

  // Decay: playbackRms = 0.1 > 0.01, rms = 0.01 -> max(0.6 * 0.98, 0.1) = 0.588.
  d.push(0.01, CHUNK_MS, 0.1);
  assert.ok(Math.abs(d.state.echoRatio - 0.588) < 1e-12);

  // rms >= bargeAt does NOT learn echoRatio.
  const beforeLoud = d.state.echoRatio;
  d.push(0.5, CHUNK_MS, 0.1); // well above bargeAt
  assert.equal(d.state.echoRatio, beforeLoud);

  // Upward learning & echoRatioMax cap (3):
  // Step 1: rms = 0.1, p = 0.1 (< bargeAt ~0.133) -> echoRatio = 1.0
  d.push(0.1, CHUNK_MS, 0.1);
  assert.ok(Math.abs(d.state.echoRatio - 1.0) < 1e-12);
  // Step 2: rms = 0.2, p = 0.1 (< bargeAt 0.224) -> echoRatio = 2.0
  d.push(0.2, CHUNK_MS, 0.1);
  assert.ok(Math.abs(d.state.echoRatio - 2.0) < 1e-12);
  // Step 3: rms = 0.4, p = 0.1 (< bargeAt 0.444) -> min(3, 4.0) = 3.0
  d.push(0.4, CHUNK_MS, 0.1);
  assert.equal(d.state.echoRatio, DEFAULTS.echoRatioMax);
  // Step 4: stays capped at echoRatioMax.
  d.push(0.5, CHUNK_MS, 0.1);
  assert.equal(d.state.echoRatio, DEFAULTS.echoRatioMax);

  // Floor must never have adapted during any of these barge chunks.
  assert.equal(d.state.floor, initialFloor);
});
