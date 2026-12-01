"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { speechChunks } = require("../../dist/voice-turns.js");

function assertNoBrokenSurrogates(chunk) {
  assert.ok(chunk.length > 0, "chunks must not be empty");
  const first = chunk.charCodeAt(0);
  const last = chunk.charCodeAt(chunk.length - 1);
  assert.ok(
    !(first >= 0xdc00 && first <= 0xdfff),
    `chunk starts with unpaired low surrogate 0x${first.toString(16)}`
  );
  assert.ok(
    !(last >= 0xd800 && last <= 0xdbff),
    `chunk ends with unpaired high surrogate 0x${last.toString(16)}`
  );
}

test("contract regression examples hold exactly", () => {
  assert.deepEqual(speechChunks("Hello. Next sentence", false), ["Hello."]);
  assert.deepEqual(speechChunks("Hello.", false), []);
  assert.deepEqual(speechChunks("Value is 3.14. Next", false), ["Value is 3.14."]);
  assert.deepEqual(
    speechChunks("Dr. Smith met Prof. Lee at 3 p.m. today. Next", false),
    ["Dr. Smith met Prof. Lee at 3 p.m. today."]
  );
  assert.deepEqual(speechChunks("你好。再见！", true), ["你好。", "再见！"]);
});

test("empty and whitespace-only inputs return []", () => {
  for (const finished of [false, true]) {
    assert.deepEqual(speechChunks("", finished), []);
    assert.deepEqual(speechChunks(" ", finished), []);
    assert.deepEqual(speechChunks("   \t\r\n  ", finished), []);
    assert.deepEqual(speechChunks("   ", finished, { first: true }), []);
  }
});

test("sentence boundaries: . ! ? require whitespace or finished end; CJK 。！？ split without spaces", () => {
  // Trailing boundary with finished=false must wait (more text may follow).
  assert.deepEqual(speechChunks("Hello!", false), []);
  assert.deepEqual(speechChunks("Really?", false), []);
  assert.deepEqual(speechChunks("你好。", false), []);
  assert.deepEqual(speechChunks("太好了！", false), []);
  assert.deepEqual(speechChunks("真的吗？", false), []);

  // Same strings with finished=true consume everything.
  assert.deepEqual(speechChunks("Hello!", true), ["Hello!"]);
  assert.deepEqual(speechChunks("Really?", true), ["Really?"]);
  assert.deepEqual(speechChunks("你好。", true), ["你好。"]);

  // Whitespace after . ! ? triggers split while finished=false.
  assert.deepEqual(speechChunks("Hello! Next", false), ["Hello!"]);
  assert.deepEqual(speechChunks("Really?\nNext", false), ["Really?"]);
  assert.deepEqual(speechChunks("Done.\tNext", false), ["Done."]);

  // CJK punctuation splits immediately once any character follows.
  assert.deepEqual(speechChunks("你好。再", false), ["你好。"]);
  assert.deepEqual(speechChunks("真的吗？是的！好了", false), ["真的吗？", "是的！"]);

  // Unterminated plain text.
  assert.deepEqual(speechChunks("Still typing without punctuation", false), []);
  assert.deepEqual(speechChunks("Still typing without punctuation", true), [
    "Still typing without punctuation",
  ]);
});

test("known abbreviations do not cause false sentence splits (case-insensitive)", () => {
  const cases = [
    "Mr. A and Mrs. B met Ms. C, Dr. D, Prof. E, Sr. F, Jr. G, and St. H yesterday. Next",
    "Compare No. 4 vs. Fig. 2, etc. in the appendix. Next",
    "Dates span Jan. Feb. Mar. Apr. Jun. Jul. Aug. Sep. Oct. Nov. Dec. here. Next",
    "John F. Kennedy met W. E. B. Du Bois in history. Next",
    "Use e.g. this, i.e. that, at 9 a.m. or 5 p.m. in the U.S. or U.K. today. Next",
    "dr. smith saw mrs. jones at 3 P.M. in the u.s. vs. u.k. per fig. 1, E.G. in JAN. ok. Next",
  ];

  for (const text of cases) {
    const expected = text.slice(0, text.lastIndexOf(" Next"));
    assert.deepEqual(speechChunks(text, false), [expected], `failed for: ${text}`);
  }
});

test("short chunks are not merged", () => {
  assert.deepEqual(speechChunks("Sure. Let me check that.", false), ["Sure."]);

  const multi = "Yes. No! Maybe?";
  const chunks = speechChunks(multi, true);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.join(""), multi);
  assert.deepEqual(
    chunks.map((c) => c.trim()),
    ["Yes.", "No!", "Maybe?"]
  );
});

test("options.first splits only the first chunk at clause boundaries after >= 24 chars", () => {
  // Default (first=false) does NOT split at clause boundary.
  const longClause = "This is a long introductory clause, and it keeps going";
  assert.deepEqual(speechChunks(longClause, false), []);
  assert.deepEqual(speechChunks(longClause, false, { first: false }), []);

  // Fewer than 24 characters before comma (23 chars) -> must NOT split.
  assert.deepEqual(
    speechChunks("12345678901234567890123, and more text", false, { first: true }),
    []
  );

  // Exactly 24 characters before comma -> splits at comma.
  assert.deepEqual(
    speechChunks("123456789012345678901234, and more text", false, { first: true }),
    ["123456789012345678901234,"]
  );

  // Trailing clause boundary at end of text with finished=false does NOT split.
  assert.deepEqual(
    speechChunks("This is a long introductory clause,", false, { first: true }),
    []
  );

  // All supported clause punctuation types: , ; : — and " – ".
  assert.deepEqual(
    speechChunks("This is a fairly long clause; and then some more", false, { first: true }),
    ["This is a fairly long clause;"]
  );
  assert.deepEqual(
    speechChunks("Here is a fairly long intro: and then some more", false, { first: true }),
    ["Here is a fairly long intro:"]
  );
  {
    const emText = "Here is a fairly long pause— and then some more";
    const emChunks = speechChunks(emText, false, { first: true });
    assert.equal(emChunks.length, 1);
    assert.ok(emText.startsWith(emChunks[0]));
    assert.ok(emChunks[0].trimEnd().endsWith("—"));
    assert.ok(!emChunks[0].includes("and then"));
  }
  {
    const enText = "Here is a fairly long pause – and then some more";
    const enChunks = speechChunks(enText, false, { first: true });
    assert.equal(enChunks.length, 1);
    assert.ok(enText.startsWith(enChunks[0]));
    assert.ok(enChunks[0].trimEnd().endsWith("–"));
    assert.ok(!enChunks[0].includes("and then"));
  }

  // Only the FIRST chunk uses clause splitting; a second long clause is NOT split.
  const twoClauses =
    "This is the first long clause, and this is a second long clause, still going";
  assert.deepEqual(speechChunks(twoClauses, false, { first: true }), [
    "This is the first long clause,",
  ]);

  // If a sentence boundary comes before a clause boundary, sentence boundary wins (and next chunk does not clause-split).
  const sentBeforeClause = "Short sentence. This is a very long clause, still going";
  assert.deepEqual(speechChunks(sentBeforeClause, false, { first: true }), [
    "Short sentence.",
  ]);

  // With finished=true and first=true, all text is consumed and joined equals input.
  const finishedClause = "This is a long introductory clause, and here is the rest.";
  const chunks = speechChunks(finishedClause, true, { first: true });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], "This is a long introductory clause,");
  assert.equal(chunks.join(""), finishedClause);
});

test("long chunks (> 500 chars) split at last space after char 100, else at 500, never inside a surrogate pair", () => {
  // Exact 500 chars stays a single chunk.
  const exact500 = "a".repeat(500);
  assert.deepEqual(speechChunks(exact500, true), [exact500]);

  // 501 chars without spaces splits at 500.
  const noSpace501 = "a".repeat(501);
  const c501 = speechChunks(noSpace501, true);
  assert.deepEqual(c501, ["a".repeat(500), "a"]);

  // Space after char 100 (at index 450): splits at that space, not at 500.
  const spaceAfter100 = "a".repeat(450) + " " + "b".repeat(100);
  const cSpace = speechChunks(spaceAfter100, true);
  assert.equal(cSpace.length, 2);
  assert.equal(cSpace.join(""), spaceAfter100);
  assert.ok(cSpace.every((c) => c.length <= 500));
  assert.equal(cSpace[0].includes("b"), false);
  assert.equal(cSpace[1].includes("a"), false);

  // Space before char 100 (at index 80): ignored, splits at 500.
  const spaceBefore100 = "a".repeat(80) + " " + "b".repeat(520);
  const cEarly = speechChunks(spaceBefore100, true);
  assert.equal(cEarly.length, 2);
  assert.equal(cEarly[0].length, 500);
  assert.equal(cEarly[1].length, 101);
  assert.equal(cEarly.join(""), spaceBefore100);

  // Long prose with spaces: every chunk <= 500, no word split in half, lossless join.
  const prose = Array.from({ length: 220 }, (_, i) => `word${i}`).join(" ");
  const cProse = speechChunks(prose, true);
  assert.ok(cProse.length >= 3);
  assert.equal(cProse.join(""), prose);
  for (const chunk of cProse) {
    assert.ok(chunk.length <= 500);
    assertNoBrokenSurrogates(chunk);
  }

  // Surrogate pair straddling index 499/500: must split at 499, not 500.
  const emojiAt500 = "a".repeat(499) + "😀" + "b".repeat(50);
  const cEmojiBoundary = speechChunks(emojiAt500, true);
  assert.equal(cEmojiBoundary.length, 2);
  assert.equal(cEmojiBoundary[0], "a".repeat(499));
  assert.equal(cEmojiBoundary[1], "😀" + "b".repeat(50));
  assert.equal(cEmojiBoundary.join(""), emojiAt500);
  for (const chunk of cEmojiBoundary) {
    assert.ok(chunk.length <= 500);
    assertNoBrokenSurrogates(chunk);
  }

  // Odd-offset stream of emojis (> 1200 code units) so every 500-unit boundary hits mid-surrogate.
  const emojiStream = "x" + "🎉".repeat(600);
  const cEmojiStream = speechChunks(emojiStream, true);
  assert.equal(cEmojiStream.join(""), emojiStream);
  for (const chunk of cEmojiStream) {
    assert.ok(chunk.length <= 500);
    assertNoBrokenSurrogates(chunk);
  }
});

test("AC4: streaming text growth never loses, adds, or duplicates characters", () => {
  const samples = [
    "Sure. Dr. Smith met Prof. Lee at 3 p.m. in the U.S. to discuss v2.1 and 3.14! Really? Yes.",
    "This is a fairly long introductory clause, and it continues into a full sentence. Then another one follows!",
    "你好！This reply mixes CJK, emojis 😀🎉🚀, and English sentences. 再见！",
    "Here is a very long uninterrupted paragraph: " +
      Array.from({ length: 180 }, (_, i) => `token${i}😀`).join(" ") +
      ". Final short sentence.",
  ];

  const stepPatterns = [
    [1], // 1 character at a time
    [1, 3, 2, 7, 1, 11, 4, 2], // realistic variable LLM token chunks
    [25], // larger chunks
  ];

  for (const fullText of samples) {
    for (const pattern of stepPatterns) {
      let buffer = "";
      let first = true;
      const emitted = [];
      let pos = 0;
      let stepIdx = 0;

      while (pos < fullText.length) {
        const size = pattern[stepIdx % pattern.length];
        stepIdx++;
        buffer += fullText.slice(pos, pos + size);
        pos += size;

        const out = speechChunks(buffer, false, { first });
        const consumed = out.join("");
        assert.ok(
          buffer.startsWith(consumed),
          `emitted chunks must be an exact prefix of unconsumed buffer`
        );
        for (const chunk of out) {
          assert.ok(chunk.length <= 500, `chunk exceeded 500 chars: ${chunk.length}`);
          assertNoBrokenSurrogates(chunk);
        }
        if (out.length > 0) {
          first = false;
        }
        emitted.push(...out);
        buffer = buffer.slice(consumed.length);
      }

      const finalChunks = speechChunks(buffer, true, { first });
      assert.equal(finalChunks.join(""), buffer, "finished=true must consume all remaining text");
      for (const chunk of finalChunks) {
        assert.ok(chunk.length <= 500, `final chunk exceeded 500 chars: ${chunk.length}`);
        assertNoBrokenSurrogates(chunk);
      }
      emitted.push(...finalChunks);

      assert.equal(emitted.join(""), fullText);
    }
  }
});

test("speechChunks is pure/idempotent and does not mutate options", () => {
  const opts = { first: true };
  const input = "This is a long introductory clause, and more follows. Next";
  const r1 = speechChunks(input, false, opts);
  const r2 = speechChunks(input, false, opts);

  assert.deepEqual(r1, r2);
  assert.deepEqual(opts, { first: true });
});
