"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const filename = path.join(__dirname, "..", "..", "dist", "agent-view.js");
const source = fs.readFileSync(filename, "utf8");

function sandbox() {
  const unexpectedDOM = () => assert.fail("The display models must not access the DOM");
  const window = { PipkinUI: { el: unexpectedDOM, icon: unexpectedDOM, spinner: unexpectedDOM } };
  const context = vm.createContext({ window });
  vm.runInContext(source, context, { filename });
  return window.PipkinAgent;
}

const plain = (value) => structuredClone(value);
const tool = (label, state = "ok", props = {}) => Object.freeze({ type: "tool", label, state, ...props });

test("readouts follow header order and omit absent optional values", () => {
  const Agent = sandbox();
  assert.deepEqual(plain(Agent.readouts({ mode: "ask", usage: { steps: 0 } })), [
    { key: "folder", text: "No folder" },
    { key: "web", text: "Web off" },
  ]);
  const run = Object.freeze({ workspace: "Project", mode: "create", web: true, notes: "AGENTS.md", usage: Object.freeze({ steps: 3, compactions: 2 }) });
  assert.deepEqual(plain(Agent.readouts(run)), [
    { key: "folder", text: "Project" },
    { key: "mode", text: "New files only" },
    { key: "notes", text: "AGENTS.md", title: "Standing instructions loaded from the workspace" },
    { key: "web", text: "Web" },
    { key: "steps", text: "3 model steps", title: "2 context compactions" },
  ]);
  const readouts = plain(Agent.readouts({ workspace: "Project", mode: "custom", usage: { steps: 1 } }));
  assert.deepEqual(readouts[1], { key: "mode", text: "custom" });
  assert.deepEqual(readouts.at(-1), { key: "steps", text: "1 model step", title: "0 context compactions" });
});

test("plan summary prioritizes the first active step and falls back to pending during work", () => {
  const Agent = sandbox();
  assert.equal(Agent.planSummary({ plan: [] }), null);
  const steps = Object.freeze([
    Object.freeze({ text: "Inspect", status: "completed" }),
    Object.freeze({ text: "Test", status: "pending" }),
    Object.freeze({ text: "Edit", status: "in_progress" }),
    Object.freeze({ text: "Review", status: "in_progress" }),
  ]);
  assert.deepEqual(plain(Agent.planSummary({ state: "working", plan: steps })), {
    done: 1, total: 4, current: "Edit", segments: ["done", "todo", "now", "now"],
  });
  assert.equal(Agent.planSummary({ state: "working", plan: steps.slice(0, 2) }).current, "Test");
  assert.equal(Agent.planSummary({ state: "stopped", plan: steps }).current, "Edit");
  assert.equal(Agent.planSummary({ state: "stopped", plan: steps.slice(0, 2) }).current, null);
  assert.deepEqual(plain(Agent.planSummary({ state: "complete", plan: steps.slice(0, 1) })), {
    done: 1, total: 1, current: null, segments: ["done"],
  });
});

test("step model splits labels, reports terse results and derives command failure", () => {
  const Agent = sandbox();
  const read = tool("Read path with spaces · lines 1–80", "ok", { name: "read_file", output: "(showing lines 1-80 of 120)" });
  assert.deepEqual(plain(Agent.stepModel(read)), {
    verb: "Read", target: "path with spaces", result: "lines 1–80 of 120", state: "ok", expandable: true,
  });
  const command = tool("Run tests", "ok", { name: "run_command", output: "Failed\n[exit code 1]" });
  assert.deepEqual(plain(Agent.stepModel(command)), {
    verb: "Run", target: "tests", result: "exit 1", state: "fail", expandable: true,
  });
  for (const [entry, result] of [
    [tool("Search files", "ok", { name: "search_text", output: "one:4:a\none:8:b\ntwo:1:c" }), "3 matches"],
    [tool("Search files", "ok", { name: "search_text", output: "(No matches found)" }), "no matches"],
    [tool("Edit file", "ok", { name: "edit_file", output: "Edited (+3 −1 lines)" }), "+3 −1"],
    [tool("Run tests", "ok", { name: "run_command", output: "[Command timed out after 30 seconds]" }), "timed out"],
    [tool("Read file", "fail", { output: "Tool error: File unavailable" }), "File unavailable"],
    [tool("Read file", "declined"), "declined"],
    [tool("Read file", "cancelled"), "canceled"],
  ]) assert.equal(Agent.stepModel(entry).result, result);
});

test("a running tool is expandable only when it has output or a diff", () => {
  const Agent = sandbox();
  assert.deepEqual(plain(Agent.stepModel(tool("Run", "running", { diff: "", output: "" }))), {
    verb: "Run", target: "", result: "running", state: "running", expandable: false,
  });
  assert.equal(Agent.stepModel(tool("Run", "running", { output: "Partial output" })).expandable, true);
  assert.equal(Agent.stepModel(tool("Edit", "running", { diff: "+change" })).expandable, true);
  assert.deepEqual(plain(Agent.stepModel(tool("Run", "waiting"))), {
    verb: "Run", target: "", result: "", state: "waiting", expandable: false,
  });
});

test("timeline preserves individual tools, entry identities and the order of displayed kinds", () => {
  const Agent = sandbox();
  const entries = Object.freeze([
    tool("List"), tool("Read"),
    { type: "thinking" }, { type: "approval", decision: "approved" },
    { type: "approval", decision: null }, { type: "text" }, { type: "memory" },
    { type: "steering" }, { type: "skill_checks" }, { type: "unknown" },
  ].map(Object.freeze));
  const { hidden, items } = Agent.timelineModel(Object.freeze({ entries }));
  assert.equal(hidden, 0);
  assert.deepEqual(Array.from(items, (item) => item.kind), [
    "tool", "tool", "thinking", "approval", "note", "note", "steering", "skill_checks", "other",
  ]);
  entries.filter((entry) => !entry.decision).forEach((entry, index) => assert.equal(items[index].entry, entry));
});

test("timeline folds earlier items only beyond the threshold and counts non-tool items in hidden", () => {
  const Agent = sandbox();
  const tools = Array.from({ length: 9 }, (_, index) => tool("Read " + index));
  assert.equal(Agent.timelineModel({ entries: tools.slice(0, 8) }).hidden, 0);
  const entries = [tools[0], { type: "text" }, tools[1], { type: "approval", decision: "denied" },
    tools[2], { type: "thinking" }, ...tools.slice(3), { type: "memory" }];
  const { hidden, items } = Agent.timelineModel({ entries });
  assert.equal(hidden, 5);
  assert.equal(items[0].entry, tools[3]);
  assert.equal(items.at(-1).entry, entries.at(-1));
  assert.equal(Agent.timelineModel({ entries }, { keepRecent: 2, foldAfter: 8 }).items[0].entry, tools[7]);
  assert.equal(Agent.timelineModel({ entries }, { foldAfter: 9 }).hidden, 0);
  assert.equal(Agent.timelineModel({ entries, showAllSteps: true }).hidden, 0);
});

test("the earliest running tool or pending approval limits the folded prefix", () => {
  const Agent = sandbox();
  const tools = Array.from({ length: 9 }, (_, index) => tool("Read " + index));
  const running = tool("Run", "running");
  const pending = { type: "approval", decision: null };
  assert.equal(Agent.timelineModel({ entries: [running, ...tools.slice(0, 8)] }).hidden, 0);
  assert.equal(Agent.timelineModel({ entries: [pending, ...tools] }).hidden, 0);
  for (const [first, second] of [[running, pending], [pending, running]]) {
    const { hidden, items } = Agent.timelineModel({ entries: [tools[0], first, tools[1], second, ...tools.slice(2)] });
    assert.equal(hidden, 1);
    assert.equal(items[0].entry, first);
    assert.equal(items[2].entry, second);
  }
  const latestRunning = Agent.timelineModel({ entries: [...tools, running] });
  assert.equal(latestRunning.items[0].entry, tools[4]);
  assert.equal(latestRunning.items.at(-1).entry, running);
});

test("only a complete run without a pending approval auto-collapses", () => {
  const Agent = sandbox();
  for (const state of ["working", "stopped", "error"]) {
    assert.equal(Agent.autoCollapse({ state, entries: [] }), false);
  }
  assert.equal(Agent.autoCollapse({ state: "complete", entries: [] }), true);
  assert.equal(Agent.autoCollapse({ state: "complete", entries: [{ type: "approval", decision: null }] }), false);
  for (const decision of ["approved", "denied", "expired"]) {
    assert.equal(Agent.autoCollapse({ state: "complete", entries: [{ type: "approval", decision }] }), true);
  }
});
