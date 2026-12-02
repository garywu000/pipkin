"use strict";
// Regression tests for Codex review round 1 (v3.0.0 beta): the canvas follows only the chat on screen,
// and a streamed stop announces "finish".
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const dist = path.join(__dirname, "..", "..", "dist");

function sandbox() {
  const listeners = new Map();
  const dispatched = [];
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
  const document = {
    documentElement: { dataset: { layout: "studio" } },
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
    dispatchEvent(event) { dispatched.push(event); for (const fn of listeners.get(event.type) || []) fn(event); return true; },
    getElementById() { return null; },
  };
  const stub = () => ({});
  const window = { PipkinUI: { el: stub, icon: stub, formatDuration: () => "1s", spinner: stub }, requestAnimationFrame() {} };
  const context = vm.createContext({ window, document, CustomEvent, console, Date, setTimeout, clearTimeout });
  return { context, window, document, dispatched };
}

function load(context, file) {
  vm.runInContext(fs.readFileSync(path.join(dist, file), "utf8"), context, { filename: file });
}

test("the Studio canvas ignores runs from a chat that is not on screen", () => {
  const { context, window, document } = sandbox();
  load(context, "studio-canvas.js");
  const seen = [];
  window.PipkinStudio.update = (run) => seen.push(run);
  const shown = { id: "A" };
  const background = { id: "B" };
  const send = (run, phase) => document.dispatchEvent(new context.CustomEvent("pipkin-run", { detail: { run, phase } }));
  send(shown, "show");
  send(background, "update");      // a run still streaming in a chat the user left
  send(background, "finish");
  send(shown, "update");
  assert.deepEqual(seen.map((run) => run && run.id), ["A", "A"]);
  assert.equal(window.PipkinStudio.shownRun(), shown);
  send(null, "show");              // opening a chat without a run clears the canvas
  assert.equal(seen.at(-1), null);
});

test("a streamed stop announces phase finish, an ordinary event announces update", () => {
  const { context, window, dispatched } = sandbox();
  load(context, "agent-view.js");
  const Agent = window.PipkinAgent;
  const run = Agent.createRun({ workspace: "w" });
  Agent.apply(run, { event: "plan", steps: [{ text: "a", status: "pending" }] });
  Agent.apply(run, { event: "stopped", message: "Stopped by you" });
  const phases = dispatched.filter((event) => event.type === "pipkin-run").map((event) => event.detail.phase);
  assert.deepEqual(phases, ["update", "finish"]);
  Agent.finish(Agent.createRun(), "complete");
  assert.equal(dispatched.at(-1).detail.phase, "finish");
});
