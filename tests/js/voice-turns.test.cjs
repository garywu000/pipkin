"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const { createDetector, speechChunks, DEFAULTS } = require("../../dist/voice-turns.js");

const CHUNK_MS = 42;

function detectorIn(mode, options) {
  const detector = createDetector(options);
  detector.reset(mode);
  return detector;
}

function pushChunks(detector, count, rms, playbackRms, lastEvent = null) {
  for (let i = 0; i < count; i += 1) {
    assert.deepEqual(detector.push(rms, CHUNK_MS, playbackRms), i === count - 1 ? lastEvent : null);
  }
}

function closeTo(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} should equal ${expected}`);
}

test("exports the frozen contract defaults and a read-only state snapshot", () => {
  assert.deepEqual(DEFAULTS, {
    startChunks: 3, preRoll: 8, speculateMs: 300, endMs: 600, endLongMs: 750,
    longUtteranceMs: 2500, maxUtteranceMs: 30000, minFloor: 0.002, startFloorK: 3.5,
    startMin: 0.012, keepFloorK: 2, keepMin: 0.008, bargeMs: 220, duckMs: 120,
    verifyMs: 160, verifyLoudFraction: 0.6, bargePreRoll: 4, bargeBlindMs: 300,
    bargeStartK: 1.8, bargeBlindK: 2.5, echoMargin: 2.2, echoRatioInit: 0.6,
    echoRatioMax: 3,
  });
  assert.ok(Object.isFrozen(DEFAULTS));
  const detector = detectorIn("listen");
  const state = detector.state;
  assert.deepEqual(state, {
    mode: "listen", inUtterance: false, floor: 0.002, echoRatio: 0.6, quietMs: 0,
    utteranceMs: 0,
  });
  state.mode = "off";
  assert.equal(detector.state.mode, "listen");
  assert.throws(() => { detector.state = state; }, TypeError);
  for (const mode of ["hearing", null, undefined, 0]) {
    assert.throws(() => detector.reset(mode), TypeError);
    assert.equal(detector.state.mode, "listen");
  }
});

test("a classic script exposes the same API through self or globalThis", () => {
  const source = readFileSync(require.resolve("../../dist/voice-turns.js"), "utf8");
  for (const context of [{}, { self: {} }]) {
    runInNewContext(source, context);
    const api = (context.self || context).PipkinVoiceTurns;
    assert.deepEqual(Object.keys(api).sort(), ["DEFAULTS", "createDetector", "speechChunks"]);
    assert.equal(api.createDetector().push(0.5, CHUNK_MS, 0), null);
    assert.equal(api.speechChunks("Sure. Next", false).join(""), "Sure.");
    assert.equal(api.DEFAULTS.duckMs, 120);
  }
});

test("the module loads as a classic script when served over loopback", async (t) => {
  const source = readFileSync(require.resolve("../../dist/voice-turns.js"));
  const server = createServer((request, response) => {
    assert.equal(request.url, "/voice-turns.js");
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end(source);
  });
  t.after(() => { server.close(); });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    t.skip(`Loopback bind blocked: ${error.code}`);
    return;
  }
  const response = await fetch(`http://127.0.0.1:${server.address().port}/voice-turns.js`);
  assert.equal(response.status, 200);
  const context = { self: {} };
  runInNewContext(await response.text(), context);
  assert.equal(context.self.PipkinVoiceTurns.speechChunks("Sure. Next", false).join(""), "Sure.");
});

test("listen requires consecutive loud chunks and keeps the most recent pre-roll", () => {
  const detector = detectorIn("listen");
  pushChunks(detector, 10, 0);
  pushChunks(detector, 2, 0.012);
  pushChunks(detector, 1, 0);
  pushChunks(detector, 3, 0.012, null, { type: "start", preRollChunks: 8 });
  assert.equal(detector.state.inUtterance, true);
  assert.equal(detector.state.utteranceMs, 8 * CHUNK_MS);
  const varied = detectorIn("listen", { preRoll: 2 });
  assert.equal(varied.push(0.1, 100), null);
  assert.equal(varied.push(0.1, 30), null);
  assert.deepEqual(varied.push(0.1, 40), { type: "start", preRollChunks: 2 });
  assert.equal(varied.state.utteranceMs, 70);
});

test("quiet listen chunks adapt the floor and floor multipliers set both thresholds", () => {
  const detector = detectorIn("listen", { minFloor: 0.01, startMin: 0, keepMin: 0 });
  assert.equal(detector.push(0, CHUNK_MS), null);
  assert.equal(detector.state.floor, 0.01);
  assert.equal(detector.push(0.02, CHUNK_MS), null);
  closeTo(detector.state.floor, 0.0105);
  assert.equal(detector.push(0.036, CHUNK_MS), null);
  const floor = 0.0105 * 0.95 + 0.036 * 0.05;
  closeTo(detector.state.floor, floor);
  pushChunks(detector, 3, floor * 3.5, null, { type: "start", preRollChunks: 6 });
  assert.equal(detector.push(floor * 2 - 0.0001, CHUNK_MS), null);
  assert.equal(detector.state.quietMs, CHUNK_MS);
  assert.equal(detector.push(floor * 2, CHUNK_MS), null);
  assert.equal(detector.state.quietMs, 0);
  closeTo(detector.state.floor, floor);
});

test("listen speculates once per quiet stretch, resumes, then ends and clears history", () => {
  const detector = detectorIn("listen");
  pushChunks(detector, 3, 0.03, null, { type: "start", preRollChunks: 3 });
  pushChunks(detector, 8, 0.007, null, { type: "speculate" });
  assert.equal(detector.state.quietMs, 336);
  pushChunks(detector, 2, 0);
  pushChunks(detector, 1, 0.008, null, { type: "resume" });
  assert.equal(detector.state.quietMs, 0);
  pushChunks(detector, 1, 0.008);
  pushChunks(detector, 8, 0, null, { type: "speculate" });
  pushChunks(detector, 7, 0, null, { type: "end", reason: "quiet" });
  assert.equal(detector.state.inUtterance, false);
  assert.equal(detector.state.utteranceMs, 0);
  assert.equal(detector.state.quietMs, 0);
  pushChunks(detector, 3, 0.03, null, { type: "start", preRollChunks: 3 });
});

test("quiet uses exact time thresholds and changes at the long-utterance cutoff", () => {
  const short = detectorIn("listen", { startChunks: 1 });
  assert.deepEqual(short.push(0.03, 42), { type: "start", preRollChunks: 1 });
  assert.equal(short.push(0, 299), null);
  assert.deepEqual(short.push(0, 1), { type: "speculate" });
  assert.equal(short.push(0, 299), null);
  assert.deepEqual(short.push(0, 1), { type: "end", reason: "quiet" });

  const long = detectorIn("listen");
  pushChunks(long, 3, 0.03, null, { type: "start", preRollChunks: 3 });
  pushChunks(long, 57, 0.03);
  pushChunks(long, 8, 0, null, { type: "speculate" });
  pushChunks(long, 10, 0, null, { type: "end", reason: "quiet" });

  const cutoff = detectorIn("listen", { startChunks: 1 });
  cutoff.push(0.03, 1900);
  assert.deepEqual(cutoff.push(0, 599), { type: "speculate" });
  assert.equal(cutoff.push(0, 1), null);
  assert.equal(cutoff.state.utteranceMs, 2500);
  assert.equal(cutoff.push(0, 149), null);
  assert.deepEqual(cutoff.push(0, 1), { type: "end", reason: "quiet" });
});

test("end takes priority over speculation and caps even continuous speech", () => {
  const quiet = detectorIn("listen", { startChunks: 1, endMs: 300 });
  quiet.push(0.03, CHUNK_MS);
  assert.deepEqual(quiet.push(0, 300), { type: "end", reason: "quiet" });

  const max = detectorIn("listen");
  pushChunks(max, 3, 0.03, null, { type: "start", preRollChunks: 3 });
  pushChunks(max, 711, 0.03);
  assert.equal(max.state.utteranceMs, 29988);
  assert.equal(max.push(0.03, 11), null);
  assert.deepEqual(max.push(0.03, 1), { type: "end", reason: "max" });

  const both = detectorIn("listen", { startChunks: 1, maxUtteranceMs: 642 });
  both.push(0.03, CHUNK_MS);
  assert.deepEqual(both.push(0, 600), { type: "end", reason: "max" });
});

test("reset clears utterance and run counters while retaining both learned levels", () => {
  const detector = detectorIn("listen");
  pushChunks(detector, 8, 0.009);
  const floor = detector.state.floor;
  detector.reset("barge");
  assert.equal(detector.push(0.08, CHUNK_MS, 0.1), null);
  closeTo(detector.state.echoRatio, 0.8);
  pushChunks(detector, 2, 0.3, 0.1);
  detector.reset("barge");
  pushChunks(detector, 3, 0.3, 0.1, { type: "duck" });
  detector.reset("barge");
  pushChunks(detector, 3, 0.3, 0.1, { type: "duck" });
  detector.reset("listen");
  pushChunks(detector, 3, 0.03, null, { type: "start", preRollChunks: 3 });
  pushChunks(detector, 8, 0, null, { type: "speculate" });
  detector.reset("off");
  pushChunks(detector, 30, 0, 0.1);
  pushChunks(detector, 30, 0.3);
  assert.deepEqual(detector.state, {
    mode: "off", inUtterance: false, floor, echoRatio: detector.state.echoRatio,
    quietMs: 0, utteranceMs: 0,
  });
  closeTo(detector.state.echoRatio, 0.8);
  detector.reset("listen");
  pushChunks(detector, 3, 0.03, null, { type: "start", preRollChunks: 3 });
});

test("zero playback barges directly and carries only recent pre-roll plus the loud run", () => {
  const detector = detectorIn("barge");
  pushChunks(detector, 8, 0, 0);
  const threshold = DEFAULTS.startMin * DEFAULTS.bargeStartK;
  pushChunks(detector, 4, threshold, 0);
  pushChunks(detector, 1, threshold - 0.0001, 0);
  pushChunks(detector, 5, threshold, 0);
  assert.deepEqual(detector.push(threshold, 10, 0), { type: "barge", preRollChunks: 10 });
  assert.equal(detector.state.utteranceMs, 9 * CHUNK_MS + 10);
  assert.equal(detector.state.mode, "listen");
  assert.equal(detector.state.inUtterance, true);
  pushChunks(detector, 8, 0, null, { type: "speculate" });
  pushChunks(detector, 1, 0.03, null, { type: "resume" });
  pushChunks(detector, 8, 0, null, { type: "speculate" });
  pushChunks(detector, 7, 0, null, { type: "end", reason: "quiet" });
});

test("unknown playback requires the higher blind threshold and 300 ms without ducking", () => {
  const detector = detectorIn("barge");
  const threshold = DEFAULTS.startMin * DEFAULTS.bargeBlindK;
  pushChunks(detector, 1, 0.025, null);
  pushChunks(detector, 7, threshold);
  assert.equal(detector.push(threshold, 5), null);
  assert.deepEqual(detector.push(threshold, 1, null), { type: "barge", preRollChunks: 10 });
  assert.equal(detector.state.utteranceMs, 342);
  assert.equal(detector.state.echoRatio, 0.6);
});

test("measured speaker echo learns for two seconds without ducking or barging", () => {
  const detector = detectorIn("barge");
  pushChunks(detector, 48, 0.05, 0.1);
  closeTo(detector.state.echoRatio, 0.5);
  assert.equal(detector.state.floor, DEFAULTS.minFloor);
  assert.equal(detector.state.mode, "barge");
  assert.equal(detector.push(0, CHUNK_MS, 0.01), null);
  closeTo(detector.state.echoRatio, 0.5);
  assert.equal(detector.push(0, CHUNK_MS, 0.02), null);
  closeTo(detector.state.echoRatio, 0.49);
  const capped = detectorIn("barge", { echoRatioMax: 0.7 });
  assert.equal(capped.push(0.1, CHUNK_MS, 0.1), null);
  assert.equal(capped.state.echoRatio, 0.7);
});

test("measured playback ducks after 120 ms and confirms with the current playback RMS", () => {
  const detector = detectorIn("barge");
  pushChunks(detector, 48, 0.05, 0.1);
  pushChunks(detector, 2, 0.05 * 3, 0.1);
  assert.equal(detector.push(0.15, 35, 0.1), null);
  assert.deepEqual(detector.push(0.15, 1, 0.1), { type: "duck" });
  pushChunks(detector, 4, 0.08, 0.012, { type: "barge", preRollChunks: 12 });
  assert.equal(detector.state.utteranceMs, 8 * CHUNK_MS + 120);
  assert.equal(detector.state.mode, "listen");
  closeTo(detector.state.echoRatio, 0.5);
});

test("duck verification uses duration, counts quiet chunks and includes the exact loud fraction", () => {
  const detector = detectorIn("barge");
  pushChunks(detector, 3, 0.2, 0.1, { type: "duck" });
  assert.equal(detector.push(0.04, 60, 0.05), null);
  assert.equal(detector.push(0.08, 96, 0.012), null);
  assert.deepEqual(detector.push(0, 17, 0.03), { type: "barge", preRollChunks: 6 });
  assert.equal(detector.state.utteranceMs, 299);
  assert.equal(detector.state.quietMs, 0);
  closeTo(detector.state.echoRatio, 0.6);
});

test("failed verification restores playback, resets the run and resumes echo learning", () => {
  const detector = detectorIn("barge");
  pushChunks(detector, 48, 0.05, 0.1);
  pushChunks(detector, 3, 0.15, 0.1, { type: "duck" });
  pushChunks(detector, 2, 0.15, 0.012);
  pushChunks(detector, 2, 0.006, 0.012, { type: "restore" });
  closeTo(detector.state.echoRatio, 0.5);
  assert.equal(detector.state.mode, "barge");
  assert.equal(detector.state.inUtterance, false);
  pushChunks(detector, 3, 0.15, 0.1, { type: "duck" });
  pushChunks(detector, 4, 0, 0.012, { type: "restore" });
  assert.equal(detector.push(0.06, CHUNK_MS, 0.1), null);
  closeTo(detector.state.echoRatio, 0.6);
});

test("listen and barge options override their corresponding rules", () => {
  const detector = detectorIn("listen", {
    startChunks: 1, preRoll: 0, minFloor: 0.001, startFloorK: 8, startMin: 0,
    keepFloorK: 3, keepMin: 0, speculateMs: 20, endMs: 40, endLongMs: 80,
    longUtteranceMs: 70, maxUtteranceMs: 400,
  });
  assert.deepEqual(detector.push(0.008, 10), { type: "start", preRollChunks: 0 });
  assert.equal(detector.state.utteranceMs, 0);
  assert.equal(detector.push(0.003, 60), null);
  assert.deepEqual(detector.push(0, 20), { type: "speculate" });
  assert.deepEqual(detector.push(0, 60), { type: "end", reason: "quiet" });

  const barge = detectorIn("barge", {
    bargeMs: 20, bargeBlindMs: 40, bargePreRoll: 1, bargeStartK: 2,
    bargeBlindK: 3, echoRatioInit: 0.5, echoMargin: 2, duckMs: 30, verifyMs: 50,
    verifyLoudFraction: 0.8, echoRatioMax: 0.5,
  });
  assert.equal(barge.push(0.023, 20, 0), null);
  assert.deepEqual(barge.push(0.024, 20, 0), { type: "barge", preRollChunks: 2 });
  barge.reset("barge");
  assert.equal(barge.push(0.025, 40), null);
  assert.deepEqual(barge.push(0.012 * 3, 40), { type: "barge", preRollChunks: 2 });
  barge.reset("barge");
  assert.equal(barge.push(0.053, 30, 0.05), null);
  assert.deepEqual(barge.push(0.05 * 0.5 * 2 + 0.002 * 2, 30, 0.05), { type: "duck" });
  assert.equal(barge.push(0.024, 39, 0), null);
  assert.deepEqual(barge.push(0, 11, 0), { type: "restore" });
});

test("speech chunks preserve the existing sentence examples and all abbreviation forms", () => {
  assert.deepEqual(speechChunks("Hello. Next sentence", false), ["Hello."]);
  assert.deepEqual(speechChunks("Hello.", false), []);
  assert.deepEqual(speechChunks("Value is 3.14. Next", false), ["Value is 3.14."]);
  assert.deepEqual(speechChunks("Dr. Smith met Prof. Lee at 3 p.m. today. Next", false),
    ["Dr. Smith met Prof. Lee at 3 p.m. today."]);
  assert.deepEqual(speechChunks("你好。再见！", true), ["你好。", "再见！"]);
  const abbreviations = "Mr. Mrs. Ms. Dr. Prof. Sr. Jr. St. VS. etc. No. Fig. Jan. Feb. Mar. Apr. Aug. Sept. Sep. Oct. Nov. Dec. Z. E.G. I.E. A.M. P.M. U.S. U.K.";
  assert.deepEqual(speechChunks(`${abbreviations} Done! Next`, false), [`${abbreviations} Done!`]);
  assert.deepEqual(speechChunks("Sure. Really? Yes!Trailing。再见！？", false),
    ["Sure.", " Really?", " Yes!Trailing。", "再见！"]);
  assert.deepEqual(speechChunks("Hello!\nNext?\tTail", false), ["Hello!", "\nNext?"]);
  assert.deepEqual(speechChunks("Hi. \n", true), ["Hi.", " \n"]);
  for (const text of ["", " \t\n"]) {
    assert.deepEqual(speechChunks(text, false), []);
    assert.deepEqual(speechChunks(text, true), []);
  }
});

test("only the first spoken chunk may end at a qualifying clause", () => {
  const prefix = "123456789012345678901234";
  for (const punctuation of [",", ";", ":", "—", " –"]) {
    const clause = prefix + punctuation;
    assert.deepEqual(speechChunks(`${clause}\tnext`, false, { first: true }), [clause]);
    assert.deepEqual(speechChunks(`${clause} next`, false), []);
    assert.deepEqual(speechChunks(clause, false, { first: true }), []);
    assert.deepEqual(speechChunks(`${clause}next`, false, { first: true }), []);
    assert.deepEqual(speechChunks(`${prefix.slice(1)}${punctuation} next`, false, { first: true }), []);
  }
  assert.deepEqual(speechChunks(`${prefix}, ${prefix}; done. Next`, false, { first: true }),
    [`${prefix},`, ` ${prefix}; done.`]);
  assert.deepEqual(speechChunks(`Sure. ${prefix}; next`, false, { first: true }), ["Sure."]);
});

test("long speech splits on a late space or a safe UTF-16 boundary", () => {
  const lateSpace = "a".repeat(500) + " tail";
  const earlySpace = "a".repeat(100) + " " + "b".repeat(450);
  const emojiAtLimit = "a".repeat(499) + "😀" + "b".repeat(550);
  assert.equal(speechChunks(lateSpace, false)[0].length, 500);
  assert.equal(speechChunks(earlySpace, false)[0].length, 500);
  assert.equal(speechChunks(emojiAtLimit, false)[0].length, 499);
  const afterCutoff = "a".repeat(101) + " " + "b".repeat(450) + ". Next";
  assert.equal(speechChunks(afterCutoff, false)[0].length, 101);
  const atLimit = "a".repeat(101) + " " + "b".repeat(397) + ".";
  assert.deepEqual(speechChunks(atLimit + " Next", false), [atLimit]);
  assert.equal(speechChunks(atLimit + "Next", false)[0].length, 101);
  assert.deepEqual(speechChunks("a".repeat(500), false), []);
  for (const text of [lateSpace, earlySpace, emojiAtLimit, afterCutoff, "😀".repeat(600)]) {
    const chunks = speechChunks(text, true);
    assert.equal(chunks.join(""), text);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 500);
      assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
  }
});

test("streaming text offsets consume each character exactly once", () => {
  const reply = "Here is the first useful clause, and the second one; done. Sure! " +
    "Dr. Smith met Prof. Lee. 你好。再见！ " + "😀".repeat(260) + " End?  ";
  const chunks = [];
  let consumed = "";
  for (let length = 1; length <= reply.length; length += 1) {
    const prefix = reply.slice(0, length);
    const next = speechChunks(prefix.slice(consumed.length), false, { first: chunks.length === 0 });
    chunks.push(...next);
    consumed += next.join("");
    assert.equal(consumed, reply.slice(0, consumed.length));
  }
  // The unconsumed whitespace stays at the caller's offset until more text arrives.
  assert.equal(reply.slice(consumed.length), "  ");
  assert.deepEqual(speechChunks(reply.slice(consumed.length), true), []);
  const finalReply = reply + "Thanks";
  chunks.push(...speechChunks(finalReply.slice(consumed.length), true));
  assert.equal(chunks[0], "Here is the first useful clause,");
  assert.equal(chunks.join(""), finalReply);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 500);
    assert.doesNotMatch(chunk, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
  }
});

test("a forced split inside a word does not make its tail look like an initial", () => {
  const text = "a".repeat(499) + "BC. Next";
  const chunks = speechChunks(text, false);
  assert.equal(chunks.join(""), "a".repeat(499) + "BC.");
});
