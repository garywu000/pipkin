"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { model } = require("../../dist/studio-canvas.js");

const idle = {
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

function run(fields = {}) {
  return { state: "working", workspace: null, startedAt: 1, endedAt: null, plan: [], entries: [], files: [], ...fields };
}

function tool(id, state, diff = "") {
  return { type: "tool", id, name: "edit_file", label: "Edit " + id, state, output: "", diff };
}

test("missing runs give the full idle model", () => {
  assert.deepEqual(model(null), idle);
  assert.deepEqual(model(undefined), idle);
});

test("a fresh working run can omit outputs", () => {
  assert.deepEqual(model(run({ workspace: "Project" })), { ...idle, state: "working", workspace: "Project" });
});

test("plan progress counts completed steps and copies step fields", () => {
  const plan = Object.freeze([
    Object.freeze({ text: "Inspect source", status: "completed", extra: true }),
    Object.freeze({ text: "Edit file", status: "in_progress" }),
    Object.freeze({ text: "Verify output", status: "pending" }),
  ]);
  const view = model(Object.freeze(run({ plan })));
  assert.deepEqual(view.progress, { done: 1, total: 3 });
  assert.deepEqual(view.plan, [
    { text: "Inspect source", status: "completed" },
    { text: "Edit file", status: "in_progress" },
    { text: "Verify output", status: "pending" },
  ]);
  assert.notStrictEqual(view.plan, plan);
  assert.notStrictEqual(view.plan[1], plan[1]);
});

test("only tool diffs are projected, with prefixes and source text preserved", () => {
  const diff = ["--- old", "+++ new", "@@ -1,2 +1,2 @@", "-old text", "+new text", " context"].join("\r\n");
  const view = model(run({ entries: [
    tool("first", "ok", diff),
    tool("no-diff", "ok"),
    { type: "text", text: "Note", diff: "+ignored" },
    tool("second", "fail", "-removed"),
    tool("declined", "declined"),
    tool("cancelled", "cancelled"),
  ] }));
  assert.deepEqual(view.changes, [
    { id: "first", label: "Edit first", state: "ok", added: 1, removed: 1, lines: [
      { kind: "ctx", text: "--- old" },
      { kind: "ctx", text: "+++ new" },
      { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
      { kind: "del", text: "-old text" },
      { kind: "add", text: "+new text" },
      { kind: "ctx", text: " context" },
    ] },
    { id: "second", label: "Edit second", state: "fail", added: 0, removed: 1, lines: [{ kind: "del", text: "-removed" }] },
  ]);
  assert.deepEqual(view.counts, { tools: 5, failed: 1 });
});

test("each change displays and counts only its first 400 lines", () => {
  const longDiff = [...Array.from({ length: 400 }, (_, i) => "+" + i), "-past the cap", "+past the cap"].join("\n");
  const { changes } = model(run({ entries: [tool("long", "ok", longDiff), tool("next", "ok", "+next")] }));
  assert.equal(changes[0].lines.length, 400);
  assert.deepEqual(changes[0].lines[0], { kind: "add", text: "+0" });
  assert.deepEqual(changes[0].lines[399], { kind: "add", text: "+399" });
  assert.equal(changes[0].added, 400);
  assert.equal(changes[0].removed, 0);
  assert.deepEqual(changes[1].lines, [{ kind: "add", text: "+next" }]);
  assert.equal(changes[1].added, 1);
  assert.equal(changes[1].removed, 0);
});

test("only approvals with an explicit null decision are pending", () => {
  const entries = [null, "approved", "denied", "expired", undefined, null].map((decision) => ({
    type: "approval", kind: "write", decision,
  }));
  entries.push({ type: "thinking", decision: null }, tool("working", "running"));
  assert.equal(model(run({ entries })).pending, 2);
});

test("outputs keep their actions and saved files fill in missing paths without duplicates", () => {
  const outputs = Object.freeze([
    Object.freeze({ path: "index.html", action: "edited", checks: ["valid"], sources: [] }),
    Object.freeze({ path: "report.md", action: "created" }),
    Object.freeze({ path: "index.html", action: "saved" }),
  ]);
  const files = Object.freeze(["notes.txt", "index.html", "notes.txt", "data.csv", "report.md"]);
  const view = model(run({ state: "complete", outputs, files }));
  assert.equal(view.state, "complete");
  assert.deepEqual(view.outputs, [
    { path: "index.html", action: "edited" },
    { path: "report.md", action: "created" },
    { path: "notes.txt", action: "saved" },
    { path: "data.csv", action: "saved" },
  ]);
  assert.notStrictEqual(view.outputs[0], outputs[0]);
});

test("current is the label of the last running tool, even with later entries", () => {
  const entries = [tool("earlier", "running"), tool("latest", "running"), tool("done", "ok"), { type: "thinking", state: "running" }];
  assert.equal(model(run({ entries })).current, "Edit latest");
  entries[1].state = "ok";
  assert.equal(model(run({ entries })).current, "Edit earlier");
  entries[0].state = "fail";
  assert.equal(model(run({ entries, state: "error" })).current, null);
});
