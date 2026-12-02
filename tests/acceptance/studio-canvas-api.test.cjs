"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const studioPath = path.resolve(__dirname, "..", "..", "dist", "studio-canvas.js");
const studio = require(studioPath);
const { model } = studio;

const IDLE_SHAPE = {
  state: "idle",
  workspace: null,
  plan: [],
  progress: { done: 0, total: 0 },
  current: null,
  changes: [],
  pending: 0,
  outputs: [],
  counts: { tools: 0, failed: 0 },
};

describe("PipkinStudio CommonJS export & DOM-free loading", () => {
  it("loads without window or document globals and exports model()", () => {
    assert.equal(typeof globalThis.window, "undefined");
    assert.equal(typeof globalThis.document, "undefined");
    assert.equal(typeof model, "function");
  });
});

describe("PipkinStudio.model() null, empty, and malformed inputs", () => {
  it("returns idle model for null, undefined, and omitted argument", () => {
    assert.deepStrictEqual(model(null), IDLE_SHAPE);
    assert.deepStrictEqual(model(undefined), IDLE_SHAPE);
    assert.deepStrictEqual(model(), IDLE_SHAPE);
  });

  it("handles falsy non-object inputs gracefully", () => {
    for (const bad of [false, 0, ""]) {
      assert.deepStrictEqual(model(bad), IDLE_SHAPE);
    }
  });

  it("handles empty object and null subfields without throwing", () => {
    const res = model({});
    assert.ok(["idle", "working", "complete", "stopped", "error"].includes(res.state));
    assert.equal(res.workspace, null);
    assert.deepStrictEqual(res.plan, []);
    assert.deepStrictEqual(res.progress, { done: 0, total: 0 });
    assert.equal(res.current, null);
    assert.deepStrictEqual(res.changes, []);
    assert.equal(res.pending, 0);
    assert.deepStrictEqual(res.outputs, []);
    assert.deepStrictEqual(res.counts, { tools: 0, failed: 0 });

    const withNulls = model({
      state: "working",
      workspace: null,
      plan: null,
      entries: null,
      files: null,
      outputs: null,
    });
    assert.equal(withNulls.state, "working");
    assert.deepStrictEqual(withNulls.plan, []);
    assert.deepStrictEqual(withNulls.changes, []);
    assert.deepStrictEqual(withNulls.outputs, []);
    assert.deepStrictEqual(withNulls.counts, { tools: 0, failed: 0 });
    assert.equal(withNulls.pending, 0);
  });
});

describe("PipkinStudio.model() state, workspace, plan, and purity", () => {
  it("preserves all valid run states and workspace", () => {
    for (const state of ["working", "complete", "stopped", "error"]) {
      const m = model({ state, workspace: "/tmp/demo", plan: [], entries: [], files: [], outputs: [] });
      assert.equal(m.state, state);
      assert.equal(m.workspace, "/tmp/demo");
    }
    const noWs = model({ state: "working", plan: [], entries: [], files: [], outputs: [] });
    assert.equal(noWs.workspace, null);
  });

  it("computes plan progress across boundaries (none, partial, all completed)", () => {
    const none = model({
      state: "working",
      plan: [
        { text: "Step 1", status: "in_progress" },
        { text: "Step 2", status: "pending" },
      ],
      entries: [],
    });
    assert.deepStrictEqual(none.progress, { done: 0, total: 2 });

    const partial = model({
      state: "working",
      plan: [
        { text: "Read repo", status: "completed" },
        { text: "Edit file", status: "in_progress" },
        { text: "Run tests", status: "pending" },
      ],
      entries: [],
    });
    assert.deepStrictEqual(partial.progress, { done: 1, total: 3 });
    assert.deepStrictEqual(partial.plan, [
      { text: "Read repo", status: "completed" },
      { text: "Edit file", status: "in_progress" },
      { text: "Run tests", status: "pending" },
    ]);

    const allDone = model({
      state: "complete",
      plan: [
        { text: "A", status: "completed" },
        { text: "B", status: "completed" },
      ],
      entries: [],
    });
    assert.deepStrictEqual(allDone.progress, { done: 2, total: 2 });
  });

  it("copies plan defensively and is pure & idempotent", () => {
    const run = {
      state: "working",
      workspace: "/ws",
      plan: [{ text: "Init", status: "pending" }],
      entries: [
        { type: "tool", id: "t1", name: "edit", label: "Edit app.js", state: "ok", diff: "+hi" },
      ],
      outputs: [{ path: "app.js", action: "edited" }],
      files: ["app.js", "notes.md"],
    };
    const snapshot = structuredClone(run);
    const m1 = model(run);
    const m2 = model(run);

    assert.deepStrictEqual(m1, m2);
    assert.deepStrictEqual(run, snapshot, "model() must not mutate input run");

    run.plan.push({ text: "Mutated", status: "completed" });
    run.plan[0].status = "completed";
    assert.equal(m1.plan.length, 1);
    assert.equal(m1.plan[0].status, "pending");

    m1.plan[0].text = "Changed";
    assert.equal(m2.plan[0].text, "Init");
  });
});

describe("PipkinStudio.model() current running tool", () => {
  it("returns null when no tool is running", () => {
    const m = model({
      state: "complete",
      entries: [
        { type: "tool", id: "1", name: "read", label: "Read a", state: "ok" },
        { type: "tool", id: "2", name: "run", label: "Test", state: "fail" },
        { type: "tool", id: "3", name: "rm", label: "Delete", state: "declined" },
        { type: "tool", id: "4", name: "wait", label: "Cancel", state: "cancelled" },
      ],
    });
    assert.equal(m.current, null);
  });

  it("returns the label of the last tool with state 'running'", () => {
    const m = model({
      state: "working",
      entries: [
        { type: "tool", id: "1", name: "read", label: "Reading config", state: "running" },
        { type: "thinking", text: "Considering options" },
        { type: "tool", id: "2", name: "grep", label: "Searching symbols", state: "running" },
        { type: "tool", id: "3", name: "stat", label: "Checking stat", state: "ok" },
        { type: "text", text: "Almost there" },
      ],
    });
    assert.equal(m.current, "Searching symbols");
  });
});

describe("PipkinStudio.model() changes, diff parsing, and 400-line cap", () => {
  it("extracts only tool entries with non-empty diff in order and classifies line kinds", () => {
    const diff = [
      "diff --git a/foo.js b/foo.js",
      "index 111..222 100644",
      "--- a/foo.js",
      "+++ b/foo.js",
      "@@ -1,4 +1,5 @@ function demo() {",
      " const keep = true;",
      "-const oldVal = 1;",
      "+const newVal = 2;",
      "+",
      "-",
      "++doublePlus",
      "--doubleMinus",
      "++++fourPlus",
      "----fourMinus",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    const m = model({
      state: "working",
      entries: [
        { type: "text", text: "hi", diff: "+not a tool" },
        { type: "tool", id: "t-empty", name: "read", label: "Empty diff", state: "ok", diff: "" },
        { type: "tool", id: "t-null", name: "read", label: "Null diff", state: "ok", diff: null },
        { type: "tool", id: "t-undef", name: "read", label: "No diff", state: "ok" },
        { type: "tool", id: "t-1", name: "edit", label: "Update foo.js", state: "ok", diff },
        { type: "tool", id: "t-2", name: "edit", label: "Update bar.js", state: "fail", diff: "-a\n+b" },
      ],
    });

    assert.equal(m.changes.length, 2);
    assert.equal(m.changes[0].id, "t-1");
    assert.equal(m.changes[0].label, "Update foo.js");
    assert.equal(m.changes[0].state, "ok");

    assert.deepStrictEqual(m.changes[0].lines, [
      { kind: "ctx", text: "diff --git a/foo.js b/foo.js" },
      { kind: "ctx", text: "index 111..222 100644" },
      { kind: "ctx", text: "--- a/foo.js" },
      { kind: "ctx", text: "+++ b/foo.js" },
      { kind: "hunk", text: "@@ -1,4 +1,5 @@ function demo() {" },
      { kind: "ctx", text: " const keep = true;" },
      { kind: "del", text: "-const oldVal = 1;" },
      { kind: "add", text: "+const newVal = 2;" },
      { kind: "add", text: "+" },
      { kind: "del", text: "-" },
      { kind: "add", text: "++doublePlus" },
      { kind: "del", text: "--doubleMinus" },
      { kind: "ctx", text: "++++fourPlus" },
      { kind: "ctx", text: "----fourMinus" },
      { kind: "ctx", text: "\\ No newline at end of file" },
      { kind: "ctx", text: "" },
    ]);

    assert.equal(m.changes[1].id, "t-2");
    assert.equal(m.changes[1].state, "fail");
    assert.deepStrictEqual(m.changes[1].lines, [
      { kind: "del", text: "-a" },
      { kind: "add", text: "+b" },
    ]);
  });

  it("caps diff lines at 400 per change (boundaries: 399, 400, 401, and multiple large changes)", () => {
    const makeDiff = (n) => Array.from({ length: n }, (_, i) => `+line ${i + 1}`).join("\n");

    const m399 = model({
      state: "working",
      entries: [{ type: "tool", id: "c399", name: "edit", label: "399", state: "ok", diff: makeDiff(399) }],
    });
    assert.equal(m399.changes[0].lines.length, 399);

    const m400 = model({
      state: "working",
      entries: [{ type: "tool", id: "c400", name: "edit", label: "400", state: "ok", diff: makeDiff(400) }],
    });
    assert.equal(m400.changes[0].lines.length, 400);
    assert.equal(m400.changes[0].lines[399].text, "+line 400");

    const m401 = model({
      state: "working",
      entries: [{ type: "tool", id: "c401", name: "edit", label: "401", state: "ok", diff: makeDiff(401) }],
    });
    assert.equal(m401.changes[0].lines.length, 400);
    assert.equal(m401.changes[0].lines[0].text, "+line 1");
    assert.equal(m401.changes[0].lines[399].text, "+line 400");

    const multi = model({
      state: "working",
      entries: [
        { type: "tool", id: "big1", name: "edit", label: "big1", state: "ok", diff: makeDiff(500) },
        { type: "tool", id: "big2", name: "edit", label: "big2", state: "ok", diff: makeDiff(450) },
      ],
    });
    assert.equal(multi.changes.length, 2);
    assert.equal(multi.changes[0].lines.length, 400);
    assert.equal(multi.changes[1].lines.length, 400);
  });
});

describe("PipkinStudio.model() approvals, outputs/files merge, and counts", () => {
  it("counts only approval entries with decision === null", () => {
    const m = model({
      state: "working",
      entries: [
        { type: "approval", id: "a1", kind: "shell", title: "Run npm test", decision: null },
        { type: "approval", id: "a2", kind: "write", title: "Write file", decision: "approved" },
        { type: "approval", id: "a3", kind: "shell", title: "Deploy", decision: "denied" },
        { type: "approval", id: "a4", kind: "shell", title: "Timeout", decision: "expired" },
        { type: "approval", id: "a5", kind: "write", title: "Write second", decision: null },
        { type: "tool", id: "t1", name: "read", label: "Not approval", state: "ok", decision: null },
      ],
    });
    assert.equal(m.pending, 2);
  });

  it("merges run.outputs with run.files without duplicates and defaults file action to 'saved'", () => {
    const m = model({
      state: "complete",
      entries: [],
      outputs: [
        { path: "dist/report.html", action: "created", checks: ["ok"], sources: ["a"] },
        { path: "src/app.js", action: "edited" },
      ],
      files: ["src/app.js", "README.md", "README.md", "dist/report.html", "notes.txt"],
    });

    assert.deepStrictEqual(
      m.outputs.map(({ path: p, action }) => ({ path: p, action })),
      [
        { path: "dist/report.html", action: "created" },
        { path: "src/app.js", action: "edited" },
        { path: "README.md", action: "saved" },
        { path: "notes.txt", action: "saved" },
      ]
    );
  });

  it("handles outputs-only and files-only runs", () => {
    const filesOnly = model({ state: "complete", files: ["a.txt", "b.txt"] });
    assert.deepStrictEqual(filesOnly.outputs, [
      { path: "a.txt", action: "saved" },
      { path: "b.txt", action: "saved" },
    ]);

    const outputsOnly = model({
      state: "complete",
      outputs: [{ path: "x.pdf", action: "exported" }],
    });
    assert.deepStrictEqual(
      outputsOnly.outputs.map(({ path: p, action }) => ({ path: p, action })),
      [{ path: "x.pdf", action: "exported" }]
    );
  });

  it("counts total tool entries and failed tool entries accurately", () => {
    const m = model({
      state: "working",
      entries: [
        { type: "thinking", text: "plan" },
        { type: "tool", id: "1", name: "read", label: "r1", state: "ok" },
        { type: "tool", id: "2", name: "bash", label: "b1", state: "fail" },
        { type: "tool", id: "3", name: "bash", label: "b2", state: "fail" },
        { type: "tool", id: "4", name: "write", label: "w1", state: "declined" },
        { type: "tool", id: "5", name: "write", label: "w2", state: "cancelled" },
        { type: "tool", id: "6", name: "grep", label: "g1", state: "running" },
        { type: "approval", id: "a1", kind: "bash", title: "Approve", decision: null },
        { type: "text", text: "summary" },
      ],
    });
    assert.deepStrictEqual(m.counts, { tools: 6, failed: 2 });
  });
});
