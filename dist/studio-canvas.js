"use strict";

(() => {
  function diffLine(text) {
    let kind = "ctx";
    if (text.startsWith("+") && !text.startsWith("+++")) kind = "add";
    else if (text.startsWith("-") && !text.startsWith("---")) kind = "del";
    else if (text.startsWith("@@")) kind = "hunk";
    return { kind, text };
  }

  function model(run) {
    const plan = (run?.plan || []).map(({ text, status }) => ({ text, status }));
    const changes = [];
    const counts = { tools: 0, failed: 0 };
    let current = null;
    let pending = 0;
    for (const entry of run?.entries || []) {
      if (entry.type === "approval" && entry.decision === null) pending++;
      if (entry.type !== "tool") continue;
      counts.tools++;
      if (entry.state === "fail") counts.failed++;
      if (entry.state === "running") current = entry.label ?? null;
      if (entry.diff) {
        const { id, label, state, diff } = entry;
        const lines = diff.split(/\r?\n/, 400).map(diffLine);
        let added = 0;
        let removed = 0;
        for (const { kind } of lines) {
          if (kind === "add") added++;
          if (kind === "del") removed++;
        }
        changes.push({ id, label, state, lines, added, removed });
      }
    }

    const outputs = [];
    const paths = new Set();
    for (const { path, action } of run?.outputs || []) {
      if (paths.has(path)) continue;
      paths.add(path);
      outputs.push({ path, action });
    }
    for (const path of run?.files || []) {
      if (paths.has(path)) continue;
      paths.add(path);
      outputs.push({ path, action: "saved" });
    }

    return {
      state: run?.state ?? "idle",
      workspace: run?.workspace ?? null,
      plan,
      progress: { done: plan.filter((step) => step.status === "completed").length, total: plan.length },
      current,
      changes,
      pending,
      outputs,
      counts,
    };
  }

  if (typeof module !== "undefined") module.exports = { model };
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const { el, icon } = window.PipkinUI;
  const tabs = [
    ["plan", "Plan", "Plans appear here while Pipkin works in Agent mode."],
    ["changes", "Changes", "File edits show here as diffs, ready to review."],
    ["output", "Output", "Saved files and pages show here."],
    ["tools", "Tools"],
  ];
  const stepLabels = { completed: "Completed", in_progress: "In progress", pending: "Pending" };
  const stepStates = { completed: "Done", in_progress: "In progress", pending: "Pending" };
  const runLabels = { working: "Working", complete: "Done", stopped: "Stopped", error: "Error" };
  const changeLabels = { waiting: "Waiting", running: "Running", ok: "OK", fail: "Failed", declined: "Declined", cancelled: "Cancelled" };

  let canvas;
  let latestRun = null;
  let framePending = false;

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function keyedRows(list, keyFor, createRow) {
    let rows = new Map();
    return (items) => {
      const next = new Map();
      let position = list.firstElementChild;
      items.forEach((item, index) => {
        const key = keyFor(item, index);
        let row = rows.get(key);
        if (!row) {
          row = createRow();
          row.node.classList.add("studio-enter");
        }
        row.render(item);
        if (row.node !== position) list.insertBefore(row.node, position);
        position = row.node.nextElementSibling;
        next.set(key, row);
      });
      for (const [key, row] of rows) {
        if (!next.has(key)) row.node.remove();
      }
      rows = next;
    };
  }

  function stepRow() {
    const glyph = el("span", { className: "studio-step-icon", role: "img" });
    const text = el("span", { className: "studio-step-text" });
    const state = el("span", { className: "studio-step-state", "aria-hidden": "true" });
    const node = el("li", { className: "studio-step" }, glyph, text, state);
    return {
      node,
      render(step) {
        if (node.dataset.status !== step.status) {
          node.dataset.status = step.status;
          glyph.setAttribute("aria-label", stepLabels[step.status]);
          glyph.replaceChildren(step.status === "completed" ? icon("check") : "");
          setText(state, stepStates[step.status] || "");
        }
        setText(text, step.text);
      },
    };
  }

  function changeRow() {
    const title = el("h3", { className: "studio-change-title" });
    const summary = el("span", { className: "studio-change-summary" });
    const stateText = el("span");
    const check = icon("check");
    const state = el("span", { className: "studio-change-state" }, check, stateText);
    const diff = el("pre", { className: "studio-diff" });
    const node = el("article", { className: "studio-change" },
      el("header", { className: "studio-change-header" }, title,
        el("div", { className: "studio-change-meta" }, summary, state)), diff);
    return {
      node,
      render(change) {
        setText(title, change.label);
        setText(summary, `+${change.added} −${change.removed}`);
        if (state.dataset.state !== change.state) {
          state.dataset.state = change.state;
          setText(stateText, changeLabels[change.state] ?? change.state);
        }
        change.lines.forEach(({ kind, text }, index) => {
          let line = diff.children[index];
          if (!line) {
            line = el("span");
            diff.append(line);
          }
          if (line.dataset.kind !== kind) line.dataset.kind = kind;
          line.classList.toggle("studio-diff-file", /^(?:---|\+\+\+)(?:\s|$)/.test(text));
          setText(line, text);
        });
        while (diff.children.length > change.lines.length) diff.lastElementChild.remove();
      },
    };
  }

  function outputRow() {
    const path = el("span", { className: "studio-path" });
    const action = el("span", { className: "studio-meta" });
    const node = el("li", { className: "studio-output" }, path, action);
    return {
      node,
      render(output) {
        setText(path, output.path);
        setText(action, output.action);
      },
    };
  }

  function mount(container = document.getElementById("harness-panel")) {
    if (canvas) return canvas.root;
    if (!container) return null;

    const harness = document.getElementById("harness-panel");
    const root = el("section", { id: "studio-canvas", className: "studio-canvas", "aria-label": "Agent canvas" });
    const ink = el("span", { className: "studio-tab-ink", "aria-hidden": "true" });
    const tablist = el("div", { className: "studio-tabs", role: "tablist", "aria-label": "Agent canvas views" });
    const changesBadge = el("span", { className: "studio-count", text: "0" });
    const warnDot = el("span", { className: "studio-warn", hidden: true, title: "Approval needed", role: "img", "aria-label": "Approval needed" });
    const panels = new Map();
    const emptyStates = new Map();
    let activeIndex = -1;

    function selectTab(index) {
      const [activeTab] = tabs[index];
      if (harness) {
        harness.dataset.studioView = activeTab === "tools" ? "tools" : "canvas";
        // The launcher can be hidden if a harness sub-view was open.
        if (activeTab === "tools") window.showHarnessView?.("home");
      }
      if (index === activeIndex) return;
      activeIndex = index;
      buttons.forEach((button, i) => {
        button.tabIndex = i === index ? 0 : -1;
        button.setAttribute("aria-selected", String(i === index));
      });
      for (const [tab, panel] of panels) panel.hidden = tab !== activeTab;
      placeInk();
    }

    // Tabs size to their labels so they fit a narrow panel; the underline follows the selected one.
    function placeInk() {
      const button = buttons?.[activeIndex];
      if (!button || !button.offsetWidth) return;
      ink.style.width = button.offsetWidth + "px";
      ink.style.transform = "translateX(" + button.offsetLeft + "px)";
    }

    const buttons = tabs.map(([tab, label, empty], index) => {
      const tabId = "studio-tab-" + tab;
      const panelId = "studio-panel-" + tab;
      if (empty) {
        const emptyState = el("p", { className: "studio-empty", text: empty });
        const panel = el("div", {
          id: panelId, className: "studio-panel", role: "tabpanel", tabIndex: 0,
          "aria-labelledby": tabId, dataset: { panel: tab },
        }, emptyState);
        panels.set(tab, panel);
        emptyStates.set(tab, emptyState);
      }
      return el("button", {
        id: tabId, type: "button", role: "tab", "aria-controls": empty ? panelId : "hp-home",
        dataset: { tab }, onClick: () => selectTab(index),
      }, label, tab === "plan" ? warnDot : null, tab === "changes" ? changesBadge : null);
    });
    tablist.append(...buttons, ink);
    tablist.addEventListener("keydown", (event) => {
      const index = buttons.indexOf(event.target);
      if (index < 0 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const next = (index + direction + buttons.length) % buttons.length;
      selectTab(next);
      buttons[next].focus();
    });

    const runState = el("p", { className: "studio-run-state" });
    const workspace = el("h2", { className: "studio-workspace", hidden: true });
    const progressCount = el("span", { className: "studio-progress-count" });
    const planHeader = el("header", { className: "studio-plan-header", hidden: true }, runState, workspace);
    const fill = el("span");
    const bar = el("div", {
      className: "studio-progress", role: "progressbar",
      "aria-label": "Plan progress", "aria-valuemin": "0",
    }, fill);
    // The bar and its count share one row under the header, so the folder name gets the full width.
    const progress = el("div", { className: "studio-progress-row", hidden: true }, bar, progressCount);
    const steps = el("ol", { className: "studio-steps", hidden: true });
    const currentText = el("span");
    const current = el("p", { className: "studio-current", hidden: true },
      el("span", { className: "studio-current-spinner", "aria-hidden": "true" }),
      el("span", { className: "studio-current-body" },
        el("strong", { className: "studio-current-label", text: "Now" }), currentText));
    const changes = el("div", { className: "studio-changes" });
    const outputs = el("ul", { className: "studio-outputs" });
    // The run header leads the Plan view; the empty hint sits under it.
    panels.get("plan").prepend(planHeader);
    panels.get("plan").append(progress, steps, current);
    panels.get("changes").append(changes);
    panels.get("output").append(outputs);
    const renderSteps = keyedRows(steps, (_, index) => index, stepRow);
    const renderChanges = keyedRows(changes, (change) => change.id, changeRow);
    const renderOutputs = keyedRows(outputs, (output) => output.path, outputRow);

    function render(view) {
      const { done, total } = view.progress;
      planHeader.hidden = view.state === "idle";
      const waiting = view.pending > 0;
      setText(runState, waiting ? "Waiting for approval" : runLabels[view.state] ?? "");
      runState.classList.toggle("studio-waiting", waiting);
      workspace.hidden = !view.workspace;
      setText(workspace, view.workspace ?? "");
      workspace.title = view.workspace ?? "";
      setText(progressCount, total ? `${done} / ${total}` : "");
      progressCount.hidden = total === 0;
      progress.hidden = total === 0;
      steps.hidden = total === 0;
      const progressChanged = bar.getAttribute("aria-valuemax") !== String(total)
        || bar.getAttribute("aria-valuenow") !== String(done);
      if (total && progressChanged) {
        fill.style.transform = "scaleX(" + (done / total) + ")";
        bar.setAttribute("aria-valuemax", String(total));
        bar.setAttribute("aria-valuenow", String(done));
      }
      // Before the model writes a plan, say what it is doing instead of showing an idle hint mid-run.
      const nowText = view.current ?? (view.state === "working" && !total ? "Planning the first step" : null);
      current.hidden = nowText === null
        || view.plan.some((step) => step.status === "in_progress" && step.text === view.current);
      setText(currentText, nowText ?? "");
      const planEmpty = emptyStates.get("plan");
      planEmpty.hidden = Boolean(total || nowText !== null);
      setText(planEmpty, view.state === "idle" ? tabs[0][2]
        : "This run finished without a step-by-step plan. Its answer is in the chat.");
      emptyStates.get("changes").hidden = view.changes.length > 0;
      emptyStates.get("output").hidden = view.outputs.length > 0;
      warnDot.hidden = view.pending === 0;
      setText(changesBadge, String(view.changes.length));
      renderSteps(view.plan);
      // A running edit that is paused on the user's approval reads as waiting, matching the Plan header.
      renderChanges(view.pending ? view.changes.map((change) => change.state === "running" ? { ...change, state: "waiting" } : change) : view.changes);
      renderOutputs(view.outputs);
    }

    // A close button that is always reachable, including on touch screens where the drawer covers the top bar.
    const close = el("button", { type: "button", className: "icon-button small studio-close", title: "Close panel (⌘⇧P)", "aria-label": "Close panel" }, icon("x"));
    close.addEventListener("click", () => {
      const toggle = document.getElementById("toggle-harness");
      toggle?.click();
      toggle?.focus();
    });
    root.append(el("div", { className: "studio-head" }, tablist, close), ...panels.values());
    if (window.ResizeObserver) new ResizeObserver(() => placeInk()).observe(tablist);
    selectTab(0);
    container.prepend(root);
    canvas = { root, render };
    // Keep the latest run while Deck hides the canvas and catch up when Studio opens.
    new MutationObserver(scheduleRender).observe(document.documentElement, {
      attributes: true, attributeFilter: ["data-layout"],
    });
    scheduleRender();
    return root;
  }

  function studioVisible() {
    return document.documentElement.dataset.layout === "studio";
  }

  function scheduleRender() {
    if (!canvas || framePending || !studioVisible()) return;
    framePending = true;
    window.requestAnimationFrame(() => {
      framePending = false;
      if (studioVisible()) canvas.render(model(latestRun));
    });
  }

  function update(run) {
    latestRun = run;
    scheduleRender();
  }

  // The canvas follows the run of the chat on screen. "show" (a chat rendered or restored) chooses that run;
  // updates and finishes from any other run, such as one still streaming in a chat you left, are ignored.
  let shownRun = null;
  document.addEventListener("pipkin-run", (event) => {
    const { run = null, phase } = event.detail || {};
    if (phase === "show") shownRun = run;
    else if (run !== shownRun) return;
    api.update(run);
  });
  const api = window.PipkinStudio = { model, mount, update, shownRun: () => shownRun };
  document.addEventListener("DOMContentLoaded", () => mount(), { once: true });
})();
