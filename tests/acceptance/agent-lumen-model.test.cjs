const test = require("node:test");
const strictAssert = require("node:assert/strict");
// Objects built inside the vm context have that realm's prototypes; compare their plain shape.
const plain = (value) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
const assert = Object.assign((...args) => strictAssert(...args), strictAssert, {
  deepStrictEqual: (actual, expected, message) => strictAssert.deepStrictEqual(plain(actual), plain(expected), message),
  deepEqual: (actual, expected, message) => strictAssert.deepStrictEqual(plain(actual), plain(expected), message),
});
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

function load() {
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const document = { documentElement: { dataset: {} }, addEventListener() {}, dispatchEvent() { return true; }, getElementById() { return null; } };
  const stub = () => ({});
  const window = { PipkinUI: { el: stub, icon: stub, formatDuration: () => "1s", spinner: stub }, requestAnimationFrame() {} };
  const context = vm.createContext({ window, document, CustomEvent, console, Date, setTimeout, clearTimeout, setInterval, clearInterval });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "..", "dist", "agent-view.js"), "utf8"), context);
  return window.PipkinAgent;
}

const Agent = load();

function makeTool(id, overrides = {}) {
  return {
    type: "tool",
    id,
    name: "read_file",
    label: `Read file-${id}.py`,
    state: "ok",
    output: "content",
    diff: "",
    open: false,
    ...overrides,
  };
}

// --- A1: Exports ---

test("A1: pure model functions are exported on window.PipkinAgent", () => {
  for (const name of ["readouts", "planSummary", "stepModel", "timelineModel", "autoCollapse"]) {
    assert.equal(typeof Agent[name], "function", `PipkinAgent.${name} should be a function`);
  }
});

// --- A1: readouts(run) ---

test("A1 readouts: no workspace shows No folder, omits mode, and shows Web off", () => {
  const run = Agent.createRun({ workspace: "", mode: "ask", web: false });
  assert.deepEqual(Agent.readouts(run), [
    { key: "folder", text: "No folder" },
    { key: "web", text: "Web off" },
  ]);
});

test("A1 readouts: workspace includes mapped mode labels and falls back for unknown mode", () => {
  const expected = {
    read: "Read only",
    ask: "Ask first",
    auto: "Auto-edit",
    turbo: "Turbo",
    create: "New files only",
    custom_mode: "custom_mode",
  };
  for (const [mode, label] of Object.entries(expected)) {
    const run = Agent.createRun({ workspace: "trip-planner", mode, web: true });
    assert.deepEqual(Agent.readouts(run), [
      { key: "folder", text: "trip-planner" },
      { key: "mode", text: label },
      { key: "web", text: "Web" },
    ]);
  }
});

test("A1 readouts: includes notes and singular/plural usage steps in order", () => {
  const runOne = Agent.createRun({ workspace: "app", mode: "auto", web: true });
  runOne.notes = "CLAUDE.md";
  runOne.usage = { steps: 1 };
  assert.deepEqual(Agent.readouts(runOne), [
    { key: "folder", text: "app" },
    { key: "mode", text: "Auto-edit" },
    { key: "notes", text: "CLAUDE.md", title: "Standing instructions loaded from the workspace" },
    { key: "web", text: "Web" },
    { key: "steps", text: "1 model step", title: "0 context compactions" },
  ]);

  const runMany = Agent.createRun({ workspace: "app", mode: "read", web: false });
  runMany.usage = { steps: 4, compactions: 2 };
  assert.deepEqual(Agent.readouts(runMany), [
    { key: "folder", text: "app" },
    { key: "mode", text: "Read only" },
    { key: "web", text: "Web off" },
    { key: "steps", text: "4 model steps", title: "2 context compactions" },
  ]);
});

test("A1 readouts: omits steps when usage.steps is 0 or absent", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  run.usage = { steps: 0, compactions: 1 };
  assert.deepEqual(Agent.readouts(run), [
    { key: "folder", text: "app" },
    { key: "mode", text: "Ask first" },
    { key: "web", text: "Web off" },
  ]);
});

// --- A1: planSummary(run) ---

test("A1 planSummary: returns null when plan is empty", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  assert.equal(Agent.planSummary(run), null);
});

test("A1 planSummary: counts done/total, picks first in_progress as current, and maps segments", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(run, {
    event: "plan",
    steps: [
      { text: "Inspect repo", status: "completed" },
      { text: "Write tests", status: "in_progress" },
      { text: "Verify edge cases", status: "in_progress" },
      { text: "Clean up", status: "pending" },
    ],
  });
  assert.deepEqual(Agent.planSummary(run), {
    done: 1,
    total: 4,
    current: "Write tests",
    segments: ["done", "now", "now", "todo"],
  });
});

test("A1 planSummary: falls back to first pending step only while run is working", () => {
  const working = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(working, {
    event: "plan",
    steps: [
      { text: "Step 1", status: "completed" },
      { text: "Step 2", status: "pending" },
      { text: "Step 3", status: "pending" },
    ],
  });
  assert.deepEqual(Agent.planSummary(working), {
    done: 1,
    total: 3,
    current: "Step 2",
    segments: ["done", "todo", "todo"],
  });

  const stopped = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(stopped, {
    event: "plan",
    steps: [
      { text: "Step 1", status: "completed" },
      { text: "Step 2", status: "pending" },
    ],
  });
  Agent.apply(stopped, { event: "stopped", message: "Stopped by user" });
  assert.deepEqual(Agent.planSummary(stopped), {
    done: 1,
    total: 2,
    current: null,
    segments: ["done", "todo"],
  });

  const completed = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(completed, {
    event: "plan",
    steps: [
      { text: "Step 1", status: "completed" },
      { text: "Step 2", status: "pending" },
    ],
  });
  Agent.apply(completed, { event: "result", text: "Finished" });
  assert.deepEqual(Agent.planSummary(completed), {
    done: 1,
    total: 2,
    current: null,
    segments: ["done", "todo"],
  });
});

test("A1 planSummary: all completed steps produce null current and all done segments", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(run, {
    event: "plan",
    steps: [
      { text: "Step 1", status: "completed" },
      { text: "Step 2", status: "completed" },
    ],
  });
  assert.deepEqual(Agent.planSummary(run), {
    done: 2,
    total: 2,
    current: null,
    segments: ["done", "done"],
  });
});

// --- A1 & A4: stepModel(entry) ---

test("A1 stepModel: search_text reports verb, target, match count, state, and expandable", () => {
  const entry = makeTool("t-search", {
    name: "search_text",
    label: "Search parse_date",
    state: "ok",
    output: "itinerary.py:21: def parse_date\nutils.py:4: parse_date(x)\ntests.py:9: parse_date('2026-01-01')\n",
    diff: "",
  });
  assert.deepEqual(Agent.stepModel(entry), {
    verb: "Search",
    target: "parse_date",
    result: "3 matches",
    state: "ok",
    expandable: true,
  });
});

test("A1 stepModel: read_file strips trailing lines suffix from target and exposes lines result", () => {
  const entry = makeTool("t-read", {
    name: "read_file",
    label: "Read itinerary.py · lines 1–80 of 120",
    state: "ok",
    output: "1: def parse_date(s):\n2:     return s\n\n[itinerary.py: showing lines 1-80 of 120]",
    diff: "",
  });
  const m = Agent.stepModel(entry);
  assert.equal(m.verb, "Read");
  assert.equal(m.target, "itinerary.py");
  assert.match(m.result, /lines 1[–-]80 of 120/);
  assert.equal(m.state, "ok");
  assert.equal(m.expandable, true);
});

test("A1 stepModel: run_command handles exit 0 and exit 1", () => {
  const okEntry = makeTool("t-run-0", {
    name: "run_command",
    label: "Run pytest -q",
    state: "ok",
    output: "3 passed in 0.12s\n[exit code 0]",
    diff: "",
  });
  const okModel = Agent.stepModel(okEntry);
  assert.equal(okModel.verb, "Run");
  assert.equal(okModel.target, "pytest -q");
  assert.equal(okModel.state, "ok");
  assert.equal(okModel.expandable, true);
  assert.ok(
    okModel.result === "" || okModel.result === "exit 0",
    `expected "" or "exit 0", got ${JSON.stringify(okModel.result)}`
  );

  const failEntry = makeTool("t-run-1", {
    name: "run_command",
    label: "Run pytest -q",
    state: "fail",
    output: "FAILED test_a.py::test_x\n[exit code 1]",
    diff: "",
  });
  assert.deepEqual(Agent.stepModel(failEntry), {
    verb: "Run",
    target: "pytest -q",
    result: "exit 1",
    state: "fail",
    expandable: true,
  });
});

test("A1 stepModel: edit_file reports +3 −1 result and expandable true", () => {
  const entry = makeTool("t-edit", {
    name: "edit_file",
    label: "Edit itinerary.py",
    state: "ok",
    output: "Edited itinerary.py (+3 −1 lines)",
    diff: "--- a/itinerary.py\n+++ b/itinerary.py\n@@ -1,2 +1,4 @@\n-old\n+new1\n+new2\n+new3\n ctx",
  });
  assert.deepEqual(Agent.stepModel(entry), {
    verb: "Edit",
    target: "itinerary.py",
    result: "+3 −1",
    state: "ok",
    expandable: true,
  });
});

test("A1 stepModel: declined and running states", () => {
  const declined = makeTool("t-dec", {
    name: "run_command",
    label: "Run rm -rf tmp",
    state: "declined",
    output: "",
    diff: "",
  });
  assert.deepEqual(Agent.stepModel(declined), {
    verb: "Run",
    target: "rm -rf tmp",
    result: "declined",
    state: "declined",
    expandable: false,
  });

  const running = makeTool("t-run", {
    name: "run_command",
    label: "Run pytest -q",
    state: "running",
    output: "",
    diff: "",
  });
  assert.deepEqual(Agent.stepModel(running), {
    verb: "Run",
    target: "pytest -q",
    result: "running",
    state: "running",
    expandable: false,
  });
});

test("A4 stepModel: expandable is false iff both output and diff are empty", () => {
  const neither = makeTool("t-none", { output: "", diff: "" });
  const onlyOutput = makeTool("t-out", { output: "some output", diff: "" });
  const onlyDiff = makeTool("t-diff", { output: "", diff: "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y" });
  const both = makeTool("t-both", { output: "Edited", diff: "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y" });

  assert.equal(Agent.stepModel(neither).expandable, false);
  assert.equal(Agent.stepModel(onlyOutput).expandable, true);
  assert.equal(Agent.stepModel(onlyDiff).expandable, true);
  assert.equal(Agent.stepModel(both).expandable, true);
});

// --- A1, A2, A3: timelineModel(run, opts) ---

test("A1 timelineModel: maps every entry type to expected kind and preserves entry references", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  const tool = makeTool("t1");
  const thinking = { type: "thinking", text: "Checking plan", live: false, open: false, ms: 800 };
  const pendingApproval = { type: "approval", id: "a1", kind: "command", title: "Run cmd", detail: "ls", decision: null };
  const textNote = { type: "text", text: "Working note" };
  const memoryNote = { type: "memory", text: "Saved preference" };
  const steering = { type: "steering", text: "Use pytest", state: "sent" };
  const skillChecks = { type: "skill_checks", checks: [] };
  const unknown = { type: "mystery", text: "?" };

  run.entries.push(tool, thinking, pendingApproval, textNote, memoryNote, steering, skillChecks, unknown);

  const res = Agent.timelineModel(run);
  assert.equal(res.hidden, 0);
  assert.deepEqual(
    res.items.map((it) => it.kind),
    ["tool", "thinking", "approval", "note", "note", "steering", "skill_checks", "other"]
  );
  const expectedEntries = [tool, thinking, pendingApproval, textNote, memoryNote, steering, skillChecks, unknown];
  res.items.forEach((it, idx) => {
    assert.strictEqual(it.entry, expectedEntries[idx]);
  });
});

test("A2 timelineModel: never groups consecutive tools into batches", () => {
  const run = Agent.createRun({ workspace: "app", mode: "read", web: false });
  const tools = [1, 2, 3, 4].map((i) => makeTool(`r${i}`, { name: "read_file", label: `Read f${i}.py` }));
  run.entries.push(...tools);

  const res = Agent.timelineModel(run);
  assert.equal(res.hidden, 0);
  assert.equal(res.items.length, 4);
  res.items.forEach((it, idx) => {
    assert.equal(it.kind, "tool");
    assert.strictEqual(it.entry, tools[idx]);
  });
});

test("A3 timelineModel: pending approvals appear as items and decided approvals are excluded", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  const t1 = makeTool("t1");
  const approved = { type: "approval", id: "a1", kind: "command", title: "Run 1", detail: "echo 1", decision: "approved" };
  const denied = { type: "approval", id: "a2", kind: "edit", title: "Edit 1", detail: "", decision: "denied" };
  const expired = { type: "approval", id: "a3", kind: "command", title: "Run 2", detail: "echo 2", decision: "expired" };
  const pending = { type: "approval", id: "a4", kind: "command", title: "Run 3", detail: "echo 3", decision: null };
  run.entries.push(t1, approved, denied, expired, pending);

  const res = Agent.timelineModel(run);
  assert.equal(res.hidden, 0);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].kind, "tool");
  assert.strictEqual(res.items[0].entry, t1);
  assert.equal(res.items[1].kind, "approval");
  assert.strictEqual(res.items[1].entry, pending);

  const runViaEvents = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(runViaEvents, { event: "approval", id: "ev1", kind: "command", title: "Run ls", detail: "ls" });
  assert.equal(Agent.timelineModel(runViaEvents).items.length, 1);
  assert.equal(Agent.timelineModel(runViaEvents).items[0].kind, "approval");

  Agent.apply(runViaEvents, { event: "approval_result", id: "ev1", approved: true });
  assert.equal(Agent.timelineModel(runViaEvents).items.length, 0);
});

test("A2 timelineModel: does not fold at foldAfter and folds at foldAfter + 1 keeping keepRecent tools", () => {
  const runAtBoundary = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  for (let i = 1; i <= 8; i++) runAtBoundary.entries.push(makeTool(`t${i}`));
  const atBoundary = Agent.timelineModel(runAtBoundary);
  assert.equal(atBoundary.hidden, 0);
  assert.equal(atBoundary.items.length, 8);

  const runOverBoundary = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  const tools = [];
  for (let i = 1; i <= 9; i++) {
    const t = makeTool(`t${i}`);
    tools.push(t);
    runOverBoundary.entries.push(t);
  }
  const overBoundary = Agent.timelineModel(runOverBoundary);
  assert.equal(overBoundary.hidden, 3);
  assert.equal(overBoundary.items.length, 6);
  assert.strictEqual(overBoundary.items[0].entry, tools[3]);
  assert.strictEqual(overBoundary.items[5].entry, tools[8]);
});

test("A2 timelineModel: counts non-tool items before cutoff in hidden and preserves items after cutoff", () => {
  const run = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  const thinking = { type: "thinking", text: "Plan", live: false, open: false, ms: 500 };
  const earlyNote = { type: "text", text: "Early note" };
  const lateNote = { type: "text", text: "Late note" };
  const decided = { type: "approval", id: "a-dec", kind: "command", title: "Run", detail: "", decision: "approved" };
  const tools = Array.from({ length: 9 }, (_, i) => makeTool(`t${i + 1}`));

  run.entries.push(
    thinking,
    tools[0],
    decided,
    earlyNote,
    tools[1],
    tools[2],
    tools[3],
    lateNote,
    tools[4],
    tools[5],
    tools[6],
    tools[7],
    tools[8]
  );

  const res = Agent.timelineModel(run);
  // Visible starts at tools[3] (6th tool from end); hidden items are thinking, tools[0], earlyNote, tools[1], tools[2] (decided excluded).
  assert.equal(res.hidden, 5);
  assert.equal(res.items.length, 7);
  assert.strictEqual(res.items[0].entry, tools[3]);
  assert.strictEqual(res.items[1].entry, lateNote);
  assert.strictEqual(res.items[6].entry, tools[8]);
});

test("A2 timelineModel: respects custom foldAfter and keepRecent options", () => {
  const run = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  const tools = Array.from({ length: 4 }, (_, i) => makeTool(`t${i + 1}`));
  run.entries.push(...tools.slice(0, 3));
  assert.equal(Agent.timelineModel(run, { foldAfter: 3, keepRecent: 2 }).hidden, 0);

  run.entries.push(tools[3]);
  const res = Agent.timelineModel(run, { foldAfter: 3, keepRecent: 2 });
  assert.equal(res.hidden, 2);
  assert.equal(res.items.length, 2);
  assert.strictEqual(res.items[0].entry, tools[2]);
  assert.strictEqual(res.items[1].entry, tools[3]);
});

test("A2 timelineModel: running tools do not trigger folding and are never folded", () => {
  const runThreshold = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  for (let i = 1; i <= 8; i++) runThreshold.entries.push(makeTool(`t${i}`));
  runThreshold.entries.push(makeTool("t-running", { state: "running", output: "" }));
  const atThreshold = Agent.timelineModel(runThreshold);
  assert.equal(atThreshold.hidden, 0);
  assert.equal(atThreshold.items.length, 9);

  const runEarlyRunning = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  const runningTool = makeTool("t-live", { state: "running", output: "" });
  runEarlyRunning.entries.push(makeTool("t0"), runningTool);
  for (let i = 1; i <= 8; i++) runEarlyRunning.entries.push(makeTool(`t${i}`));
  const res = Agent.timelineModel(runEarlyRunning);
  assert.ok(res.items.some((it) => it.entry === runningTool), "running tool must not be folded");
  assert.equal(res.hidden + res.items.length, 10);
  assert.ok(res.hidden <= 1);
});

test("A2 timelineModel: pending approvals are never folded", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  const pending = { type: "approval", id: "a-wait", kind: "command", title: "Run cmd", detail: "pytest", decision: null };
  run.entries.push(makeTool("t0"), pending);
  for (let i = 1; i <= 8; i++) run.entries.push(makeTool(`t${i}`));

  const res = Agent.timelineModel(run);
  assert.ok(res.items.some((it) => it.entry === pending), "pending approval must not be folded");
  assert.equal(res.hidden + res.items.length, 10);
  assert.ok(res.hidden <= 1);
});

test("A2 timelineModel: showAllSteps disables folding", () => {
  const run = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  for (let i = 1; i <= 12; i++) run.entries.push(makeTool(`t${i}`));
  run.showAllSteps = true;

  const res = Agent.timelineModel(run);
  assert.equal(res.hidden, 0);
  assert.equal(res.items.length, 12);
});

// --- A1: autoCollapse(run) ---

test("A1 autoCollapse: true for complete run without pending approvals (including decided approvals)", () => {
  const complete = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  Agent.apply(complete, { event: "result", text: "All done" });
  assert.equal(Agent.autoCollapse(complete), true);

  const completeWithDecided = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  completeWithDecided.entries.push({
    type: "approval",
    id: "a1",
    kind: "command",
    title: "Run tests",
    detail: "pytest",
    decision: "approved",
  });
  Agent.apply(completeWithDecided, { event: "result", text: "All done" });
  assert.equal(Agent.autoCollapse(completeWithDecided), true);
});

test("A1 autoCollapse: false for complete run with pending approval", () => {
  const run = Agent.createRun({ workspace: "app", mode: "ask", web: false });
  Agent.apply(run, { event: "result", text: "Waiting" });
  run.entries.push({
    type: "approval",
    id: "a-pending",
    kind: "edit",
    title: "Edit itinerary.py",
    detail: "",
    decision: null,
  });
  assert.equal(Agent.autoCollapse(run), false);
});

test("A1 autoCollapse: false for working, stopped, and error runs", () => {
  const working = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  assert.equal(Agent.autoCollapse(working), false);

  const stopped = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  Agent.apply(stopped, { event: "stopped", message: "Cancelled" });
  assert.equal(Agent.autoCollapse(stopped), false);

  const errored = Agent.createRun({ workspace: "app", mode: "auto", web: false });
  errored.state = "error";
  assert.equal(Agent.autoCollapse(errored), false);
});
