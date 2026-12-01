"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createDetector, speechChunks, DEFAULTS } = require("../../dist/voice-turns.js");

const EXPECTED_DEFAULTS = {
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
};

test("exports createDetector, speechChunks, and frozen DEFAULTS with contract values", () => {
  assert.equal(typeof createDetector, "function");
  assert.equal(typeof speechChunks, "function");
  assert.equal(typeof DEFAULTS, "object");
  assert.ok(DEFAULTS !== null);
  assert.equal(Object.isFrozen(DEFAULTS), true);

  for (const [key, value] of Object.entries(EXPECTED_DEFAULTS)) {
    assert.equal(DEFAULTS[key], value, `DEFAULTS.${key}`);
  }

  assert.throws(() => {
    DEFAULTS.startChunks = 99;
  }, TypeError);
  assert.equal(DEFAULTS.startChunks, 3);
});

test("works as a browser classic script exposing global PipkinVoiceTurns", () => {
  const source = fs.readFileSync(require.resolve("../../dist/voice-turns.js"), "utf8");
  const sandbox = {};
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);

  const api = sandbox.PipkinVoiceTurns;
  assert.equal(typeof api, "object");
  assert.equal(typeof api.createDetector, "function");
  assert.equal(typeof api.speechChunks, "function");
  assert.equal(Object.isFrozen(api.DEFAULTS), true);
  assert.equal(api.DEFAULTS.startChunks, 3);

  const d = api.createDetector();
  d.reset("listen");
  assert.equal(d.state.mode, "listen");
  // The array comes from another VM realm, so compare its contents rather than its prototype.
  assert.deepEqual(Array.from(api.speechChunks("Hello. Next", false)), ["Hello."]);
});

test("detector.state exposes all contract fields and is a read-only snapshot", () => {
  const d = createDetector();
  const s1 = d.state;

  assert.ok(["listen", "barge", "off"].includes(s1.mode));
  assert.equal(s1.inUtterance, false);
  assert.equal(typeof s1.floor, "number");
  assert.ok(Number.isFinite(s1.floor) && s1.floor >= DEFAULTS.minFloor);
  assert.equal(s1.echoRatio, DEFAULTS.echoRatioInit);
  assert.equal(s1.quietMs, 0);
  assert.equal(s1.utteranceMs, 0);

  // Mutating a returned snapshot must not affect detector internals.
  s1.mode = "off";
  s1.inUtterance = true;
  s1.floor = 999;
  s1.echoRatio = 999;
  s1.quietMs = 999;
  s1.utteranceMs = 999;

  const s2 = d.state;
  assert.equal(s2.inUtterance, false);
  assert.notEqual(s2.floor, 999);
  assert.equal(s2.echoRatio, DEFAULTS.echoRatioInit);
  assert.equal(s2.quietMs, 0);
  assert.equal(s2.utteranceMs, 0);

  // Assigning to detector.state must fail in strict mode (getter-only).
  assert.throws(() => {
    d.state = { mode: "off" };
  }, TypeError);
});

test("reset(mode) validates mode and throws TypeError on invalid values without corrupting state", () => {
  const d = createDetector();
  d.reset("listen");

  const invalidModes = ["", "idle", "LISTEN", "Barge", "OFF", null, undefined, 0, 1, {}, [], true];
  for (const bad of invalidModes) {
    assert.throws(
      () => d.reset(bad),
      TypeError,
      `expected TypeError for reset(${JSON.stringify(bad)})`
    );
  }

  assert.equal(d.state.mode, "listen");
  assert.equal(d.state.inUtterance, false);
});

test("reset(mode) clears utterance and counters but preserves learned floor and echoRatio", () => {
  const d = createDetector();
  d.reset("listen");

  // Adapt floor upward in listen mode.
  for (let i = 0; i < 40; i++) {
    d.push(0.01, 42);
  }
  const learnedFloor = d.state.floor;
  assert.ok(learnedFloor > DEFAULTS.minFloor);

  // Start an utterance and accumulate some quiet time.
  for (let i = 0; i < 3; i++) d.push(0.1, 42);
  assert.equal(d.state.inUtterance, true);
  d.push(0.001, 42);
  assert.ok(d.state.quietMs > 0);
  assert.ok(d.state.utteranceMs > 0);

  // Switch to barge and learn echoRatio.
  d.reset("barge");
  assert.equal(d.state.mode, "barge");
  assert.equal(d.state.inUtterance, false);
  assert.equal(d.state.quietMs, 0);
  assert.equal(d.state.utteranceMs, 0);
  assert.equal(d.state.floor, learnedFloor);

  d.push(0.1, 42, 0.1); // rms < bargeAt -> echoRatio jumps from 0.6 to 1.0
  const learnedEcho = d.state.echoRatio;
  assert.ok(Math.abs(learnedEcho - 1.0) < 1e-9);

  // Reset through off and back to listen: both floor and echoRatio must persist.
  d.reset("off");
  assert.equal(d.state.mode, "off");
  assert.equal(d.state.floor, learnedFloor);
  assert.equal(d.state.echoRatio, learnedEcho);

  d.reset("listen");
  d.reset("listen"); // idempotent repeat reset
  assert.equal(d.state.mode, "listen");
  assert.equal(d.state.inUtterance, false);
  assert.equal(d.state.quietMs, 0);
  assert.equal(d.state.utteranceMs, 0);
  assert.equal(d.state.floor, learnedFloor);
  assert.equal(d.state.echoRatio, learnedEcho);
});

test("off mode always returns null and learns neither floor nor echoRatio", () => {
  const d = createDetector();
  d.reset("off");
  const initialFloor = d.state.floor;
  const initialEcho = d.state.echoRatio;

  const inputs = [
    [0, 42, null],
    [0.01, 42, null],
    [0.5, 42, 0],
    [0.1, 42, 0.1],
    [0.9, 42, 0.2],
  ];
  for (let round = 0; round < 10; round++) {
    for (const [rms, ms, pb] of inputs) {
      assert.equal(d.push(rms, ms, pb), null);
    }
  }

  assert.equal(d.state.mode, "off");
  assert.equal(d.state.inUtterance, false);
  assert.equal(d.state.floor, initialFloor);
  assert.equal(d.state.echoRatio, initialEcho);
});

test("options object is copied at creation and does not share state across instances", () => {
  const opts = { startChunks: 2, speculateMs: 200 };
  const d1 = createDetector(opts);
  const d2 = createDetector();

  // Mutating caller options after creation must not alter d1.
  opts.startChunks = 10;
  opts.speculateMs = 9999;

  d1.reset("listen");
  d2.reset("listen");

  // d1 starts after 2 loud chunks; d2 still requires 3.
  assert.equal(d1.push(0.1, 42), null);
  assert.equal(d1.push(0.1, 42)?.type, "start");

  assert.equal(d2.push(0.1, 42), null);
  assert.equal(d2.push(0.1, 42), null);
  assert.equal(d2.push(0.1, 42)?.type, "start");

  // Advancing d1 to end has zero effect on d2.
  for (let i = 0; i < 20; i++) d1.push(0, 42);
  assert.equal(d1.state.inUtterance, false);
  assert.equal(d2.state.inUtterance, true);
});

test("detector is completely deterministic across identical runs", () => {
  const sequence = [
    ["reset", "listen"],
    ["push", 0.004, 42, null],
    ["push", 0.005, 42, null],
    ["push", 0.05, 42, null],
    ["push", 0.05, 42, null],
    ["push", 0.05, 42, null],
    ["push", 0.001, 42, null],
    ["push", 0.001, 300, null],
    ["push", 0.05, 42, null],
    ["push", 0.001, 700, null],
    ["reset", "barge"],
    ["push", 0.05, 42, 0.1],
    ["push", 0.3, 42, 0.1],
    ["push", 0.3, 42, 0.1],
    ["push", 0.3, 42, 0.1],
    ["push", 0.2, 42, 0.012],
    ["push", 0.2, 42, 0.012],
    ["push", 0.2, 42, 0.012],
    ["push", 0.2, 42, 0.012],
  ];

  function run() {
    const d = createDetector();
    const events = [];
    for (const step of sequence) {
      if (step[0] === "reset") {
        d.reset(step[1]);
      } else {
        events.push(d.push(step[1], step[2], step[3]));
      }
    }
    return { events, state: d.state };
  }

  assert.deepEqual(run(), run());
});
