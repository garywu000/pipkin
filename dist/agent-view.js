"use strict";

/* Agent run state + timeline rendering. */
(() => {
  const { icon, el, formatDuration } = window.PipkinUI;

  const TOOL_ICONS = {
    list_files: "folder", search_text: "search", read_file: "file", read_files: "file", outline_file: "file", write_file: "edit", edit_file: "edit",
    run_command: "terminal", write_page: "edit", write_artifact: "file", web_search: "globe", web_fetch: "globe", remember: "brain", update_plan: "list",
    terminal_run: "terminal", terminal_read: "terminal", browser_open: "globe", browser_read: "globe",
    map_document: "file", check_page: "check", schedule_task: "clock",
  };
  const MODE_LABELS = { read: "Read only", ask: "Ask first", auto: "Auto-edit", turbo: "Turbo", create: "New files only" };

  function createRun(meta = {}) {
    return {
      version: 2, state: "working", startedAt: Date.now(), endedAt: null,
      workspace: meta.workspace || null, workspacePath: meta.workspacePath || null,
      mode: meta.mode || "ask", web: Boolean(meta.web),
      plan: [], workingNotes: [], entries: [], files: [], draft: "", answer: "", usage: null, runId: null, checkpointId: meta.checkpointId || null,
    };
  }

  function lastLiveThinking(run) {
    return run.entries.findLast((entry) => entry.type === "thinking" && entry.live);
  }

  function endThinking(run) {
    const live = lastLiveThinking(run);
    if (live) {
      live.live = false;
      live.ms = (live.ms || 0) + (Date.now() - (live.segmentStart || live.startedAt || Date.now()));
    }
  }

  function thinkingMs(entry) {
    if (Number.isFinite(entry.ms)) return entry.ms;
    return entry.endedAt && entry.startedAt ? entry.endedAt - entry.startedAt : 0;
  }

  function settleDraft(run) {
    endThinking(run);
    if (run.draft.trim()) run.entries.push({ type: "text", text: run.draft.trim() });
    run.draft = "";
  }

  function showSavedFiles(run, paths) {
    const files = run.files ||= [];
    for (const path of paths) {
      if (files.includes(path)) continue;
      files.push(path);
      run.entries.push({ type: "text", text: "Saved “" + path + "” to the workspace." });
    }
  }

  /** Upsert result-card records ({path, action, checks, sources}) sent by the server. */
  function mergeOutputs(run, records) {
    const outputs = run.outputs ||= [];
    for (const record of records || []) {
      if (!record?.path) continue;
      const index = outputs.findIndex((item) => item.path.toLowerCase() === record.path.toLowerCase());
      const copy = { path: record.path, action: record.action, checks: [...(record.checks || [])], sources: [...(record.sources || [])] };
      if (record.undo) copy.undo = record.undo;
      // A record already undone on this page keeps that state unless a newer write replaced its undo entry.
      const previous = index < 0 ? null : outputs[index];
      if (previous?.undone && previous.undo === copy.undo) copy.undone = previous.undone;
      if (index < 0) outputs.push(copy);
      else outputs[index] = copy;
    }
  }

  /** Apply one streamed server event. Returns extra info for the caller. */
  function apply(run, event) {
    switch (event.event) {
      case "run":
        run.runId = event.id;
        if (event.workspace) run.workspace = event.workspace;
        if (event.workspacePath) run.workspacePath = event.workspacePath;
        run.notes = event.notes || null;
        run.mode = event.mode || run.mode;
        break;
      case "checkpoint_restored":
        run.plan = event.plan;
        if (Array.isArray(event.notes)) run.workingNotes = event.notes;
        for (const action of event.activity) {
          if (action.type === "text") {
            run.entries.push({ type: "text", text: action.text });
            continue;
          }
          run.entries.push({ type: "tool", id: action.id, name: action.name, label: action.label, output: action.preview,
            state: action.cancelled ? "cancelled" : action.ok === true ? "ok" : action.ok === null ? "declined" : "fail" });
          if (action.scheduleStatus === "saved" && action.scheduledTask) run.scheduledTask = action.scheduledTask;
        }
        for (const label of event.uncertain) {
          run.entries.push({ type: "text", text: "Interrupted action to review: " + label });
        }
        showSavedFiles(run, event.files || []);
        mergeOutputs(run, event.outputs);
        break;
      case "output":
        mergeOutputs(run, [event]);
        return { output: true };
      case "step":
        endThinking(run);
        run.draft = "";
        break;
      case "model_step":
        run.modelPhase = event.planning ? "Planning" : "Preparing the next action";
        break;
      case "thinking": {
        let entry = lastLiveThinking(run);
        const last = run.entries.at(-1);
        if (!entry && last && last.type === "thinking") {
          // Consecutive model turns with only a hidden plan update between them: keep one "Thought" row.
          entry = last;
          entry.live = true;
          entry.segmentStart = Date.now();
          if (entry.text.trim()) entry.text += "\n\n";
        }
        if (!entry) {
          entry = { type: "thinking", text: "", live: true, open: false, ms: 0, segmentStart: Date.now() };
          run.entries.push(entry);
        }
        entry.text += event.text;
        break;
      }
      case "delta":
        endThinking(run);
        run.draft += event.text;
        break;
      case "tool":
        settleDraft(run);
        if (event.name === "update_plan" || event.name === "save_note") break;
        run.entries.push({ type: "tool", id: event.id, name: event.name, label: event.label, state: "running", output: "", diff: "", open: false });
        break;
      case "tool_result": {
        const entry = run.entries.find((item) => item.type === "tool" && item.id === event.id);
        if (entry) {
          entry.state = event.cancelled ? "cancelled" : event.ok === true ? "ok" : event.ok === null ? "declined" : "fail";
          entry.output = event.preview || "";
        }
        let scheduleSaved = false;
        if (event.scheduleStatus) {
          const card = run.entries.find((item) => item.type === "approval" && item.kind === "schedule" && item.toolId === event.id);
          if (card && card.decision === "approved") {
            card.saveStatus = event.scheduleStatus;
            card.saveMessage = event.preview || "";
          }
          if (event.scheduleStatus === "saved" && event.scheduledTask) {
            run.scheduledTask = event.scheduledTask;
            scheduleSaved = true;
          }
        }
        if (event.saved_file) showSavedFiles(run, [event.saved_file]);
        if (scheduleSaved) return { scheduleSaved: true };
        break;
      }
      case "diff": {
        const entry = run.entries.find((item) => item.type === "tool" && item.id === event.id);
        if (entry) entry.diff = event.text;
        break;
      }
      case "approval":
        settleDraft(run);
        run.entries.push({ type: "approval", id: event.id, kind: event.kind, title: event.title, detail: event.detail, decision: null, toolId: event.kind === "schedule" ? [...run.entries].reverse().find((item) => item.type === "tool" && item.name === "schedule_task")?.id : null });
        return { approval: true };
      case "approval_result": {
        const entry = run.entries.find((item) => item.type === "approval" && item.id === event.id);
        if (entry) {
          delete entry.submitting;
          entry.decision = event.cancelled ? "expired" : event.approved ? "approved" : "denied";
          if (event.cancelled) entry.reason = event.reason || null;
        }
        break;
      }
      case "plan":
        run.plan = (event.steps || []).map((step) => ({ text: step.text, status: step.status }));
        break;
      case "notes":
        run.workingNotes = Array.isArray(event.notes) ? event.notes : [];
        break;
      case "memory":
        settleDraft(run);
        run.entries.push({ type: "memory", text: event.text });
        return { memory: event.text };
      case "skill_checks": {
        settleDraft(run);
        const entry = {
          type: "skill_checks",
          skill: event.skill || null,
          results: Array.isArray(event.results) ? event.results : [],
          passed: Boolean(event.passed),
          retrying: Boolean(event.retrying),
        };
        const previous = run.entries.findLast((item) => item.type === "skill_checks" && item.retrying);
        if (previous && !entry.retrying) Object.assign(previous, entry);
        else run.entries.push(entry);
        break;
      }
      case "progress":
      case "notice":
        endThinking(run);
        run.draft = "";
        run.entries.push({ type: "text", text: event.text });
        break;
      case "steering_queued": {
        const entry = run.entries.find((item) => item.type === "steering" && item.id === event.id);
        if (!entry) run.entries.push({ type: "steering", id: event.id, text: event.text, state: "sending" });
        else if (entry.state === "sending") entry.state = "queued";
        break;
      }
      case "steering_failed":
        run.entries = run.entries.filter((entry) => entry.type !== "steering" || entry.id !== event.id);
        break;
      case "steering":
        endThinking(run);
        run.draft = "";
        {
          const entry = run.entries.find((item) => item.type === "steering" && item.id === event.id);
          if (entry) entry.state = "applied";
          else run.entries.push({ type: "steering", id: event.id, text: event.text, state: "applied" });
        }
        break;
      case "result":
        endThinking(run);
        run.answer = event.text;
        run.draft = "";
        run.state = "complete";
        run.endedAt = Date.now();
        settleScheduleSaves(run);
        return { final: event.text };
      case "stopped":
        if (event.text) run.draft = "";
        showSavedFiles(run, event.files || []);
        mergeOutputs(run, event.outputs);
        finish(run, "stopped", event.text || "Stopped after the current step.");
        return { final: run.answer };
      case "usage":
        run.usage = { tokens: event.tokens, seconds: event.seconds, steps: event.steps, compactions: event.compactions, timings: event.timings };
        break;
      default:
        break;
    }
    return {};
  }

  function settleScheduleSaves(run) {
    for (const entry of run.entries) {
      if (entry.type === "approval" && entry.kind === "schedule" && entry.decision === "approved" && !entry.saveStatus) {
        entry.saveStatus = "unknown";
        entry.saveMessage = "Pipkin did not receive the save result. Check Scheduled before trying again.";
        run.scheduledTask ||= { unknown: true, title: entry.title || entry.detail?.task?.title || "Scheduled task" };
      }
    }
  }

  function finish(run, state, message) {
    run.state = state;
    run.endedAt = Date.now();
    endThinking(run);
    if (run.draft.trim() && state !== "complete") settleDraft(run);
    for (const entry of run.entries) {
      if (entry.type === "tool" && entry.state === "running") entry.state = "fail";
      if (entry.type === "approval" && !entry.decision) {
        delete entry.submitting;
        entry.decision = "expired";
        entry.reason = "ended";
      }
    }
    settleScheduleSaves(run);
    if (message) run.answer = message;
  }

  /* ---------------- rendering ---------------- */

  const spinner = () => PipkinUI.spinner();

  function statusIcon(state) {
    if (state === "running") return el("span", { className: "step-icon" }, spinner());
    if (state === "waiting") return el("span", { className: "step-icon" }, icon("shield"));
    const declined = state === "declined" || state === "cancelled";
    const cls = declined ? "declined" : state === "fail" ? "fail" : "ok";
    const name = declined ? "x" : state === "fail" ? "alert" : "check";
    return el("span", { className: "step-icon " + cls }, icon(name));
  }

  function diffView(text) {
    const pre = el("div", { className: "tool-output diff" });
    for (const line of text.split("\n")) {
      const cls = line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
      pre.append(el("span", { className: cls, text: line || " " }));
    }
    return pre;
  }

  function commandResult(entry) {
    const output = entry.output || "";
    if (/\[Command timed out[^\]\n]*\]\s*$/.test(output)) return "timed out";
    const exit = output.match(/\[exit code (-?\d+)\]\s*$/);
    return exit ? "exit " + exit[1] : "";
  }

  function actionState(entry) {
    if (entry.state === "ok" && entry.name === "run_command") {
      const result = commandResult(entry);
      if (result && result !== "exit 0") return "fail";
    }
    return entry.state;
  }

  /** A short, human summary of a tool result, shown at the end of its row. */
  function toolMeta(entry) {
    const out = entry.output || "";
    if (entry.state === "running") return null;
    if (entry.state === "cancelled") return el("span", { className: "tool-meta", text: "canceled" });
    if (entry.state === "declined") return el("span", { className: "tool-meta", text: "declined" });
    if (out.startsWith("Tool error:")) return el("span", { className: "tool-meta fail", title: out, text: out.replace("Tool error: ", "") });
    let match;
    switch (entry.name) {
      case "read_file":
        match = out.match(/showing lines (\d+)-(\d+) of (\d+)/);
        return match ? el("span", { className: "tool-meta", text: `lines ${match[1]}–${match[2]} of ${match[3]}` }) : null;
      case "outline_file":
        match = out.match(/(\d+) lines, (\d+) outline entries/);
        return match ? el("span", { className: "tool-meta", text: `${match[2]} entries · ${match[1]} lines` }) : null;
      case "search_text": {
        if (out.startsWith("(No matches")) return el("span", { className: "tool-meta", text: "no matches" });
        const count = out.split("\n").filter((line) => /^[^\s].*:\d+:|\(file name match\)/.test(line)).length;
        return el("span", { className: "tool-meta", text: `${count} ${count === 1 ? "match" : "matches"}` });
      }
      case "list_files": {
        const count = out.split("\n").filter((line) => line.trim() && !line.startsWith("…")).length;
        return el("span", { className: "tool-meta", text: `${count} items` });
      }
      case "write_file":
      case "edit_file":
      case "write_page":
        match = out.match(/\(\+(\d+) −(\d+) lines\)/);
        return match ? el("span", { className: "tool-meta" }, el("b", { className: "add", text: "+" + match[1] }), " ", el("b", { className: "del", text: "−" + match[2] })) : null;
      case "run_command": {
        const result = commandResult(entry);
        return result ? el("span", { className: "tool-meta " + (result === "exit 0" ? "good" : "fail"), text: result }) : null;
      }
      case "web_search": {
        const count = (out.match(/^(?:\[S\d+\]|\d+\.) /gm) || []).length;
        return count ? el("span", { className: "tool-meta", text: `${count} results` }) : null;
      }
      case "web_fetch":
        match = out.match(/^Title: (.+)$/m);
        return match ? el("span", { className: "tool-meta", title: match[1], text: match[1] }) : null;
      default:
        return null;
    }
  }

  function toolEntry(entry, onChange, awaiting = false) {
    const details = el("details", { className: "tool-step", open: entry.open });
    details.addEventListener("toggle", () => { entry.open = details.open; onChange?.(); });
    const text = entry.label.replace(/ · lines .*$/, "");
    const space = text.indexOf(" ");
    const verb = space > 0 ? text.slice(0, space) : text;
    const target = space > 0 ? text.slice(space + 1) : "";
    const label = el("span", { className: "tool-label" }, el("span", { className: "tool-verb", text: verb }), target ? " " : null, target ? el("code", { text: target }) : null);
    const meta = el("span", { className: "tool-meta-slot" });
    const toolIcon = TOOL_ICONS[entry.name] || (entry.name?.startsWith("github_")
      ? (/commit|upload|push|create|merge|update|publish|comment/.test(entry.name) ? "edit" : "globe")
      : "sparkle");
    details.append(el("summary", {},
      el("span", { className: "tool-kind" }, icon(toolIcon)),
      label, meta, icon("chevron-right", "icon chev-sm")));
    const content = el("div");
    details.append(content);
    const node = el("li", { className: "step-tool" }, statusIcon(entry.state), details);
    let state, diff, output;
    const update = (waiting) => {
      const nextState = actionState(entry);
      const nextOutput = entry.output || (!entry.diff && entry.state === "running" && !waiting ? "Running…" : "");
      if (state === nextState && diff === entry.diff && output === nextOutput) return;
      if (state !== nextState) {
        state = nextState;
        node.dataset.state = state;
        node.firstChild.replaceWith(statusIcon(state));
      }
      diff = entry.diff;
      output = nextOutput;
      const tag = toolMeta(entry);
      meta.replaceChildren(...(tag ? [tag] : []));
      content.replaceChildren(...[
        diff ? diffView(diff) : null,
        output ? el("div", { className: "tool-output", text: output }) : null,
      ].filter(Boolean));
    };
    update(awaiting);
    return { node, update };
  }

  /* A schedule_task proposal: what will run, when, and where. Nothing is created until the user confirms. */
  function scheduleCard(entry, onApprove) {
    const schedule = window.PipkinSchedule;
    const detail = entry.detail && typeof entry.detail === "object" ? entry.detail : {};
    const task = detail.task || {};
    const flagged = new Set(detail.needsClarification || []);
    const EXPIRED = { steering: "Skipped (you steered the run)", stop: "Canceled (the run is stopping)", ended: "Canceled when the run stopped" };
    const heading = entry.decision === "approved" ? (entry.saveStatus === "saved" ? "Scheduled" : entry.saveStatus === "unknown" ? "Save unconfirmed" : entry.saveStatus ? "Not scheduled" : "Saving task…") : entry.decision === "denied" ? "Not scheduled"
      : entry.decision === "expired" ? EXPIRED[entry.reason] || "Not answered" : "Create this scheduled task?";
    const card = el("div", { className: "approval-card schedule-proposal", dataset: { decision: entry.decision === "approved" && entry.saveStatus !== "saved" ? (entry.saveStatus && entry.saveStatus !== "unknown" ? "denied" : "pending") : entry.decision || "pending" } });
    const permBadge = !entry.decision
      ? el("span", { className: "schedule-proposal-perm", text: (task.access === "create" ? "Creates new files" : "Read only") + (task.web ? " · Web" : "") })
      : null;
    card.append(el("header", {}, icon(entry.saveStatus === "saved" ? "check" : entry.decision === "approved" && (!entry.saveStatus || entry.saveStatus === "unknown") ? "clock" : entry.decision ? "x" : "clock"),
      el("span", { text: entry.decision ? `${heading} · ${entry.title}` : heading }), permBadge));
    if (entry.decision) {
      if (entry.saveStatus && entry.saveStatus !== "saved" && entry.saveMessage) card.append(el("p", { className: "schedule-proposal-status-note", text: entry.saveMessage }));
      if (entry.decision === "approved" && (entry.saveStatus === "saved" || entry.saveStatus === "unknown") && schedule?.open) {
        const openBtn = el("button", {
          type: "button", className: "button small",
          text: entry.saveStatus === "saved" ? "Open Scheduled" : "Check Scheduled",
        });
        openBtn.addEventListener("click", () => schedule.open("tasks"));
        card.append(el("footer", {}, el("span", { className: "decision", text: entry.saveStatus === "saved" ? "Saved to your Scheduled tasks." : "" }), openBtn));
      }
      return card;
    }
    const when = task.schedule ? (schedule?.describe(task.schedule) || "") : "";
    const whenGuessed = ["kind", "days", "time", "date"].some((field) => flagged.has(field));
    const nextRunText = detail.nextRun ? (schedule?.moment(detail.nextRun) || detail.nextRun) : "Not set";
    const safetyText = task.access === "create"
      ? "Never edits existing files or runs commands"
      : "Read-only · never runs commands";
    const hero = el("div", { className: "schedule-proposal-hero" },
      el("div", { className: "schedule-proposal-title", text: task.title || entry.title || "Scheduled task" }),
      el("div", { className: "schedule-proposal-when" + (whenGuessed ? " guessed" : "") },
        icon("clock"),
        el("span", { text: when || "Not set" }),
        whenGuessed ? el("span", { className: "schedule-guessed-pill", text: "Guessed" }) : null));
    const metaChip = (glyph, labelText, valueText) => el("div", { className: "schedule-proposal-chip" },
      icon(glyph),
      el("span", { className: "chip-label", text: labelText }),
      el("strong", { text: valueText }));
    const meta = el("div", { className: "schedule-proposal-meta" },
      metaChip("clock", "Next run", nextRunText),
      detail.folder ? metaChip("folder", "Folder", detail.folder) : null,
      metaChip("shield", "Safeguards", safetyText));
    card.append(hero, meta);
    card.append(el("div", { className: "schedule-proposal-prompt" },
      el("span", { text: "What Pipkin will do each run" }),
      el("p", { text: task.prompt || "" })));
    if (flagged.size) {
      const names = { kind: "how often", days: "which days", time: "the time", date: "the date" };
      const list = [...flagged].map((field) => names[field]).filter(Boolean).join(", ");
      card.append(el("div", { className: "schedule-proposal-note" },
        icon("alert"),
        el("span", { text: `Pipkin guessed ${list}. Double-check the schedule above, or use Edit details.` })));
    }
    const footer = el("footer");
    const busy = Boolean(entry.submitting);
    const notNow = el("button", { type: "button", className: "button small", text: "Not now", disabled: busy });
    const edit = el("button", { type: "button", className: "button small", text: "Edit details…", disabled: busy || !schedule?.openDraft });
    const create = el("button", { type: "button", className: "button small accent", text: busy ? "Creating…" : "Create task", disabled: busy });
    notNow.addEventListener("click", () => onApprove?.(entry, false));
    create.addEventListener("click", () => onApprove?.(entry, true));
    edit.addEventListener("click", () => schedule.openDraft(task, {
      folderName: detail.folder, onSave: (edited) => onApprove?.(entry, true, edited),
    }));
    footer.append(el("span", { className: "decision", text: "Runs automatically while Pipkin is open." }), notNow, edit, create);
    card.append(footer);
    return card;
  }

  function formatBytes(size) {
    if (!Number.isFinite(size)) return "";
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  }

  function parseGithubApprovalDetail(detail) {
    if (typeof detail !== "string") return { data: null, diff: "" };
    const splitAt = detail.indexOf("\n\nDiff:\n");
    const jsonPart = splitAt >= 0 ? detail.slice(0, splitAt) : detail;
    const diff = splitAt >= 0 ? detail.slice(splitAt + 8) : "";
    try {
      const parsed = JSON.parse(jsonPart);
      return { data: parsed && typeof parsed === "object" ? parsed : null, diff };
    } catch {
      return { data: null, diff: "" };
    }
  }

  function githubApprovalCard(entry, onApprove) {
    const EXPIRED = { steering: "Skipped (you steered the run)", stop: "Canceled (the run is stopping)", ended: "Canceled when the run stopped" };
    const heading = entry.decision === "approved" ? "Approved" : entry.decision === "denied" ? "Declined"
      : entry.decision === "expired" ? EXPIRED[entry.reason] || "Not answered" : "Review GitHub action";
    const { data, diff } = parseGithubApprovalDetail(entry.detail);
    const repo = data?.repository || "";
    const account = data?.account || "";
    const payload = data?.payload && typeof data.payload === "object" ? data.payload : {};
    const expected = data?.expectedState && typeof data.expectedState === "object" ? data.expectedState : {};
    const card = el("div", { className: "approval-card github-approval", dataset: { decision: entry.decision || "pending" } });
    const repoPill = !entry.decision && repo ? el("span", { className: "schedule-proposal-perm", text: repo }) : null;
    card.append(el("header", {},
      icon(entry.decision === "approved" ? "check" : entry.decision ? "x" : "globe"),
      el("span", { text: entry.decision ? `${heading} · ${entry.title}` : heading }),
      repoPill));
    if (entry.decision) return card;

    const body = el("div", { className: "github-approval-body" });
    body.append(el("div", { className: "github-approval-hero" },
      el("div", { className: "schedule-proposal-title", text: entry.title || data?.action || "GitHub action" }),
      account ? el("div", { className: "github-approval-sub", text: `Account @${account}${repo ? ` · ${repo}` : ""}` }) : null));

    const chips = [];
    const chip = (glyph, labelText, valueText) => el("div", { className: "schedule-proposal-chip" },
      icon(glyph), el("span", { className: "chip-label", text: labelText }), el("strong", { text: valueText }));
    if (data?.branch || payload.branch) chips.push(chip("globe", "Branch", data?.branch || payload.branch));
    if (payload.head && payload.base) chips.push(chip("globe", "Branches", `${payload.head} → ${payload.base}`));
    if (payload.localBranch && payload.remoteBranch) chips.push(chip("globe", "Push", `${payload.localBranch} → ${payload.remoteBranch}`));
    if (payload.ref && expected.base) chips.push(chip("globe", "From", `${expected.base} (${String(expected.sha || "").slice(0, 7)})`));
    if (payload.merge_method) chips.push(chip("check", "Method", payload.merge_method));
    if (expected.checksPassed === true) {
      const count = (expected.checks?.length || 0) + (expected.statuses?.length || 0);
      chips.push(chip("check", "CI checks", count ? `${count} passed` : "None reported"));
    }
    if (payload.tag_name || expected.tag) chips.push(chip("sparkle", "Tag", payload.tag_name || expected.tag));
    if (typeof payload.draft === "boolean") chips.push(chip("note", "Mode", payload.draft ? "Draft" : "Publish now"));
    if (payload.prerelease === true) chips.push(chip("alert", "Channel", "Pre-release"));
    if (expected.assetName) {
      chips.push(chip("file", "Asset", `${expected.assetName} (${formatBytes(expected.bytes)})`));
      if (expected.source) chips.push(chip("folder", "Source", `${expected.workspace ? expected.workspace + "/" : ""}${expected.source}`));
    }
    if (Number.isInteger(expected.commitCount)) {
      chips.push(chip("list", "Commits", `${expected.commitCount} (${expected.fileCount || 0} files)`));
      if (expected.newBranch) chips.push(chip("sparkle", "Remote", "Creates new branch"));
    }
    if (payload.state) chips.push(chip("check", "State", payload.state + (payload.state_reason ? ` (${payload.state_reason})` : "")));
    if (data?.message || payload.message) chips.push(chip("chat", "Message", data?.message || payload.message));
    if (chips.length) body.append(el("div", { className: "github-approval-chips" }, ...chips));

    if (expected.workingTreeDirty) {
      body.append(el("div", { className: "schedule-proposal-note github-approval-warn" },
        icon("alert"),
        el("span", { text: "Your local folder has uncommitted changes. Only committed Git history will be pushed." })));
    }
    if (Array.isArray(expected.commits) && expected.commits.length) {
      body.append(el("div", { className: "github-approval-section" },
        el("span", { className: "github-section-label", text: `Commits to push (${expected.commitCount})` }),
        el("ul", { className: "github-commit-list" }, ...expected.commits.slice(0, 12).map((c) => el("li", {},
          el("code", { text: c.sha }),
          el("span", { className: "github-commit-subject", text: c.subject }),
          el("small", { text: [c.author, c.date].filter(Boolean).join(" · ") }))))));
    }
    if (Array.isArray(expected.changes) && expected.changes.length) {
      body.append(el("div", { className: "github-approval-section" },
        el("span", { className: "github-section-label", text: `Files in commit (${expected.changes.length})` }),
        el("ul", { className: "github-file-list" }, ...expected.changes.map((c) => {
          const kind = c.encoding === "binary" ? `Binary · ${formatBytes(c.bytes)}`
            : c.new === null ? "Delete" : c.previousBlob ? "Modify" : "Add";
          return el("li", {},
            el("span", { className: "github-file-kind", dataset: { kind: c.new === null && c.encoding !== "binary" ? "del" : c.encoding === "binary" ? "bin" : "mod" }, text: kind }),
            el("code", { text: c.path }),
            c.sha256 ? el("small", { text: `sha256:${c.sha256.slice(0, 10)}` }) : null);
        }))));
    }
    if (diff) {
      body.append(el("div", { className: "github-approval-section" },
        el("span", { className: "github-section-label", text: "Diff" }),
        diffView(diff)));
    }
    const textPreview = payload.title && payload.body !== undefined
      ? `${payload.title}${payload.body ? "\n\n" + payload.body : ""}`
      : (payload.body || (payload.name && payload.tag_name ? `${payload.name}${payload.body ? "\n\n" + payload.body : ""}` : ""));
    if (textPreview && !diff) {
      body.append(el("div", { className: "schedule-proposal-prompt github-approval-text" },
        el("span", { text: "Content" }),
        el("p", { text: textPreview })));
    }
    body.append(el("details", { className: "github-raw-details" },
      el("summary", {}, icon("chevron-right", "icon chev-sm"), el("span", { text: "Inspect exact payload" })),
      el("div", { className: "tool-output", text: entry.detail || "" })));
    card.append(body);

    const footer = el("footer");
    const deny = el("button", { type: "button", className: "button small", text: "Deny", disabled: Boolean(entry.submitting) });
    const allow = el("button", { type: "button", className: "button small accent", disabled: Boolean(entry.submitting),
      text: entry.submitting ? "Sending…" : "Approve GitHub action" });
    deny.addEventListener("click", () => onApprove?.(entry, false));
    allow.addEventListener("click", () => onApprove?.(entry, true));
    footer.append(el("span", { className: "decision", text: repo ? `Writes to ${repo} only if you approve.` : "Writes to the selected GitHub repository." }), deny, allow);
    card.append(footer);
    return card;
  }

  function driveApprovalCard(entry, onApprove) {
    const EXPIRED = { steering: "Skipped (you steered the run)", stop: "Canceled (the run is stopping)", ended: "Canceled when the run stopped" };
    const heading = entry.decision === "approved" ? "Approved" : entry.decision === "denied" ? "Declined"
      : entry.decision === "expired" ? EXPIRED[entry.reason] || "Not answered" : "Review Google Drive action";
    let data = null;
    try { data = JSON.parse(entry.detail || ""); } catch { data = null; }
    const folder = data?.folder || "";
    const account = data?.account || "";
    const target = data?.target || "";
    const op = data?.operation || "";
    const card = el("div", { className: "approval-card github-approval drive-approval", dataset: { decision: entry.decision || "pending" } });
    const folderPill = !entry.decision && folder ? el("span", { className: "schedule-proposal-perm", text: folder }) : null;
    card.append(el("header", {},
      icon(entry.decision === "approved" ? "check" : entry.decision ? "x" : "folder"),
      el("span", { text: entry.decision ? `${heading} · ${entry.title}` : heading }),
      folderPill));
    if (entry.decision) return card;

    const body = el("div", { className: "github-approval-body" });
    body.append(el("div", { className: "github-approval-hero" },
      el("div", { className: "schedule-proposal-title", text: entry.title || "Google Drive action" }),
      account || target ? el("div", { className: "github-approval-sub",
        text: [account, target ? `Target: ${target}` : ""].filter(Boolean).join(" · ") }) : null));

    const chips = [];
    const chip = (glyph, labelText, valueText) => el("div", { className: "schedule-proposal-chip" },
      icon(glyph), el("span", { className: "chip-label", text: labelText }), el("strong", { text: valueText }));
    if (folder) chips.push(chip("folder", "Folder", folder));
    if (data?.payload?.name && (op === "drive_create_doc" || op === "drive_create_folder")) {
      chips.push(chip(op === "drive_create_folder" ? "folder" : "note", "Name", data.payload.name));
    }
    if (data?.tabId) chips.push(chip("list", "Tab", data.tabId));
    if (data?.range) chips.push(chip("list", "Range", data.range));
    if (data?.mode) chips.push(chip("edit", "Mode", data.mode === "append" ? "Append rows" : "Update range"));
    if (data?.slideIndex) chips.push(chip("note", "Slide", `#${data.slideIndex}`));
    if (data?.heading) chips.push(chip("note", "Heading", `H${data.level || 2} · ${data.heading}`));
    if (data?.after) chips.push(chip("search", "Insert after", data.after.slice(0, 60)));
    if (data?.fileName) {
      chips.push(chip("file", "Upload", `${data.fileName} (${formatBytes(data.bytes || 0)})`));
      if (data.sourcePath) chips.push(chip("folder", "Source", data.sourcePath));
      if (data.mimeType) chips.push(chip("note", "Type", data.mimeType));
      if (data.sha256) chips.push(chip("check", "SHA-256", data.sha256.slice(0, 12)));
    }
    if (chips.length) body.append(el("div", { className: "github-approval-chips" }, ...chips));

    if (typeof data?.originalText === "string" && typeof data?.replacementText === "string") {
      const oldLines = data.originalText.split("\n").map((l) => "-" + l).join("\n");
      const newLines = data.replacementText.split("\n").map((l) => "+" + l).join("\n");
      const syntheticDiff = `--- ${target || "document"}\n+++ ${target || "document"}\n@@ replace @@\n${oldLines}\n${newLines}`;
      body.append(el("div", { className: "github-approval-section" },
        el("span", { className: "github-section-label", text: "Text change" }),
        diffView(syntheticDiff)));
    }
    if (Array.isArray(data?.values) && data.values.length) {
      const renderTable = (rows, labelText) => {
        const table = el("table", { className: "drive-sheet-table" });
        const tbody = el("tbody");
        for (const row of rows.slice(0, 12)) {
          const tr = el("tr");
          for (const cell of (Array.isArray(row) ? row : [row]).slice(0, 8)) {
            tr.append(el("td", { text: String(cell ?? "") }));
          }
          tbody.append(tr);
        }
        table.append(tbody);
        return el("div", { className: "github-approval-section" },
          el("span", { className: "github-section-label", text: labelText }),
          el("div", { className: "drive-sheet-preview" }, table));
      };
      if (Array.isArray(data.existingValues) && data.existingValues.length) {
        body.append(renderTable(data.existingValues, `Current cells (${data.existingValues.length} row${data.existingValues.length === 1 ? "" : "s"})`));
      }
      body.append(renderTable(data.values, `${data.mode === "append" ? "Rows to append" : "New cell values"} (${data.values.length} row${data.values.length === 1 ? "" : "s"})`));
    }
    if (data?.slideTitle || data?.slideBody) {
      body.append(el("div", { className: "drive-slide-preview" },
        data.slideTitle ? el("strong", { text: data.slideTitle }) : null,
        data.slideBody ? el("p", { text: data.slideBody }) : null));
    }
    const textPreview = data?.initialContent || data?.appendText || data?.body || "";
    if (textPreview) {
      body.append(el("div", { className: "schedule-proposal-prompt github-approval-text" },
        el("span", { text: data?.initialContent ? "Initial content" : "Content" }),
        el("p", { text: textPreview })));
    }
    body.append(el("details", { className: "github-raw-details" },
      el("summary", {}, icon("chevron-right", "icon chev-sm"), el("span", { text: "Inspect exact payload" })),
      el("div", { className: "tool-output", text: entry.detail || "" })));
    card.append(body);

    const footer = el("footer");
    const deny = el("button", { type: "button", className: "button small", text: "Deny", disabled: Boolean(entry.submitting) });
    const allow = el("button", { type: "button", className: "button small accent", disabled: Boolean(entry.submitting),
      text: entry.submitting ? "Sending…" : "Approve Drive action" });
    deny.addEventListener("click", () => onApprove?.(entry, false));
    allow.addEventListener("click", () => onApprove?.(entry, true));
    footer.append(el("span", { className: "decision", text: folder ? `Writes to Google Drive (${folder}) only if you approve.` : "Writes to the selected Google Drive folder." }), deny, allow);
    card.append(footer);
    return card;
  }

  function approvalCard(entry, onApprove) {
    if (entry.kind === "schedule") return scheduleCard(entry, onApprove);
    if (entry.kind === "github") return githubApprovalCard(entry, onApprove);
    if (entry.kind === "drive") return driveApprovalCard(entry, onApprove);
    const card = el("div", { className: "approval-card", dataset: { decision: entry.decision || "pending", kind: entry.kind || "edit" } });
    const EXPIRED = { steering: "Skipped (you steered the run)", stop: "Canceled (the run is stopping)", ended: "Canceled when the run stopped" };
    const heading = entry.decision === "approved" ? "Approved" : entry.decision === "denied" ? "Declined"
      : entry.decision === "expired" ? EXPIRED[entry.reason] || "Not answered" : "Needs your approval";
    card.append(el("header", {}, icon(entry.decision === "approved" ? "check" : entry.decision ? "x" : entry.kind === "command" ? "terminal" : "edit"), el("span", { text: `${heading} · ${entry.title}` })));
    // Once decided, the approval is shown beside the action's result inside its batch.
    if (entry.decision) return card;
    card.append(entry.kind === "edit" ? diffView(entry.detail) : el("div", { className: "tool-output", text: entry.kind === "drive" ? entry.detail : "$ " + entry.detail }));
    const footer = el("footer");
    if (!entry.decision) {
      const deny = el("button", { type: "button", className: "button small", text: "Deny", disabled: Boolean(entry.submitting) });
      const allow = el("button", { type: "button", className: "button small accent", disabled: Boolean(entry.submitting),
        text: entry.submitting ? "Sending…" : entry.kind === "drive" ? "Approve Drive action" : entry.kind === "command" ? "Run command" : "Apply change" });
      deny.addEventListener("click", () => onApprove?.(entry, false));
      allow.addEventListener("click", () => onApprove?.(entry, true));
      footer.append(el("span", { className: "decision", text: entry.kind === "drive" ? "Writes to the selected Google Drive folder." : entry.kind === "command" ? (/your terminal/i.test(entry.title || "") ? "Types into your terminal panel." : "Runs in your workspace folder.") : "Writes to your workspace folder." }), deny, allow);
    }
    card.append(footer);
    return card;
  }

  function thoughtPreview(text, live) {
    const lines = text.trim().split(/\n+/).map((line) => line.trim()).filter(Boolean);
    const line = (live ? lines.at(-1) : lines[0]) || "";
    return line.replace(/[*_`#>]/g, "").slice(0, 200);
  }

  function thinkingEntry(entry, onChange) {
    const details = el("details", { className: "thinking-step", open: entry.open });
    details.addEventListener("toggle", () => { entry.open = details.open; onChange?.(); });
    const label = el("span", { className: "label" });
    const preview = el("span", { className: "thought-preview" });
    const header = el("summary", {}, label, preview, icon("chevron-right", "icon chev-sm"));
    const text = document.createTextNode("");
    details.append(header, el("div", { className: "reasoning-text", tabindex: 0 }, text));
    const glyph = el("span", { className: "step-icon" });
    const node = el("li", { className: "step-thinking" }, glyph, details);
    let live;
    const update = () => {
      if (entry.live !== live) {
        live = entry.live;
        glyph.replaceChildren(live ? spinner() : icon("bulb"));
        header.classList.toggle("live", live);
        const ms = thinkingMs(entry);
        label.textContent = live ? "Thinking" : ms >= 1000 ? `Thought for ${formatDuration(ms)}` : "Thought";
      }
      if (text.data !== entry.text) {
        if (entry.text.startsWith(text.data)) text.appendData(entry.text.slice(text.length));
        else text.data = entry.text;
        preview.textContent = thoughtPreview(entry.text, entry.live);
      }
    };
    update();
    return { node, update };
  }

  function legacyEntry(entry) {
    return el("li", {}, statusIcon(entry.kind === "blocked" ? "fail" : "ok"), el("div", { className: "legacy-entry" }, el("b", { text: entry.kind }), entry.text));
  }

  function isScheduleOnlyRun(run) {
    const tools = run.entries.filter((entry) => entry.type === "tool");
    const hasSchedule = tools.some((entry) => entry.name === "schedule_task")
      || run.entries.some((entry) => entry.type === "approval" && entry.kind === "schedule");
    return hasSchedule && tools.every((entry) => entry.name === "schedule_task");
  }

  function currentActivity(run) {
    const pendingSchedule = run.entries.find((entry) => entry.type === "approval" && entry.kind === "schedule" && !entry.decision);
    if (pendingSchedule) return "Review scheduled task";
    if (run.entries.some((entry) => entry.type === "approval" && entry.kind === "schedule" && entry.decision === "approved" && !entry.saveStatus)) {
      return "Saving scheduled task";
    }
    if (run.entries.some((entry) => entry.type === "approval" && !entry.decision)) return "Waiting for your approval";
    if (lastLiveThinking(run)) return "Thinking";
    if (run.entries.findLast((entry) => entry.type === "tool")?.state === "running") return "Running an action";
    if (run.draft.trim()) return "Writing the answer";
    // Name the plan step in progress, so the collapsed header says what the run is doing.
    return run.plan.find((step) => step.status === "in_progress")?.text || run.modelPhase || "Working";
  }

  function summaryText(run, now) {
    const tools = run.entries.filter((entry) => entry.type === "tool").length;
    const elapsed = formatDuration((run.endedAt || now) - run.startedAt, run.state !== "working");
    const steps = tools ? ` · ${tools} ${tools === 1 ? "action" : "actions"}` : "";
    if (run.state === "working") {
      if (run.entries.some((entry) => entry.type === "approval" && entry.kind === "schedule" && !entry.decision)) {
        return "Review scheduled task";
      }
      return `${currentActivity(run)} · ${elapsed}${steps}`;
    }
    if (run.state === "stopped") return `Stopped after ${elapsed}${steps}`;
    if (run.state === "error") return `Stopped with an error · ${elapsed}${steps}`;
    if (isScheduleOnlyRun(run)) {
      return run.scheduledTask && !run.scheduledTask.unknown ? `Scheduled task · ${elapsed}` : `Schedule check · ${elapsed}`;
    }
    return `Worked for ${elapsed}${steps}`;
  }

  function planCard(steps, title, working) {
    const done = steps.filter((step) => step.status === "completed").length;
    const percent = Math.round((done / steps.length) * 100);
    return el("div", { className: "plan-card" },
      el("h4", {}, icon("list"), el("span", { text: title }), el("span", { className: "plan-progress", text: `${done} of ${steps.length}` })),
      el("div", { className: "plan-bar", role: "progressbar", "aria-valuenow": String(percent), "aria-valuemin": "0", "aria-valuemax": "100" }, el("i", { style: `width:${percent}%` })),
      el("ol", {}, steps.map((step) => el("li", { dataset: { status: step.status } },
        el("span", { className: "box" }, step.status === "completed" ? icon("check") : step.status === "in_progress" && working ? spinner() : null),
        el("span", { text: step.text })))));
  }

  function syncChildren(parent, nodes) {
    for (const [index, node] of nodes.entries()) {
      const current = parent.children[index] || null;
      if (current !== node) parent.insertBefore(node, current);
    }
    while (parent.children.length > nodes.length) parent.lastElementChild.remove();
  }

  function mount(run, { onApprove, onChange } = {}) {
    const root = el("div", { className: "agent-run" });
    if (run.version !== 2) {
      const legacy = el("details", { className: "tool-step" },
        el("summary", {}, icon("bot"), el("span", { text: "Agent activity" })),
        el("ol", { className: "timeline" }, (run.entries || []).map(legacyEntry)));
      root.append(legacy);
      return { element: root, render() {}, collapse() { legacy.open = false; } };
    }
    let open = !(run.state === "complete" && isScheduleOnlyRun(run));
    let timer = 0;
    let state, badgesKey, planKey, planState, notesKey;
    const rows = new WeakMap();
    const groups = new WeakMap();
    const glyph = el("span", { className: "agent-summary-icon" });
    const label = el("span", { className: "summary-text" });
    const summary = el("button", { type: "button", className: "agent-summary" }, glyph, label, icon("chevron-right", "icon chev"));
    const badges = el("div", { className: "agent-badges" });
    const plan = el("div");
    const notesSlot = el("div");
    const timeline = el("ol", { className: "timeline" });
    const body = el("div", { className: "agent-body" }, plan, notesSlot, timeline);
    const busyText = el("span");
    const busyRow = el("li", { className: "step-now" }, el("span", { className: "step-icon" }, spinner()), busyText);
    root.append(el("div", { className: "agent-head" }, summary, badges), body);
    summary.addEventListener("click", () => { open = root.dataset.open !== "true"; render(); });

    function rowFor(entry, waiting = false) {
      let row = rows.get(entry);
      if (!row) {
        if (entry.type === "tool") row = toolEntry(entry, onChange);
        else if (entry.type === "thinking") row = thinkingEntry(entry, onChange);
        else if (entry.type === "approval") {
          const node = el("li", { className: "step-approval" });
          const card = el("div");
          let decision = "";
          const update = () => {
            const next = [entry.decision || (entry.submitting ? "submitting" : ""), entry.saveStatus || "", entry.title || ""].join("|");
            if (decision === next) return;
            decision = next;
            card.replaceChildren(approvalCard(entry, onApprove));
            const iconState = entry.kind === "schedule" && entry.decision === "approved"
              ? (entry.saveStatus === "saved" ? "ok" : !entry.saveStatus ? "running" : "declined")
              : (entry.decision === "approved" ? "ok" : entry.decision ? "declined" : "running");
            if (card.parentNode === node) node.firstChild.replaceWith(statusIcon(iconState));
          };
          node.append(statusIcon("running"), card);
          row = { node, card, update };
        } else if (entry.type === "steering") {
          const status = el("small");
          const node = el("li", { className: "step-steering" }, el("div", { className: "steering-message" },
            el("header", {}, el("strong", { text: "You" }), status), el("p", { text: entry.text })));
          const update = () => {
            const text = entry.state === "sending" ? "Sending…" : entry.state === "queued"
              ? run.state === "working" ? "Queued for next step" : "Queued in Work checkpoint" : "Steered the run";
            if (status.textContent !== text) status.textContent = text;
          };
          row = { node, update };
        } else if (entry.type === "skill_checks") {
          const node = el("li", { className: "step-skill-checks" });
          const card = el("details", { className: "skill-checks-card" });
          const title = el("span");
          const count = el("span", { className: "skill-badge" });
          const list = el("ul");
          card.append(el("summary", {}, title, count, icon("chevron-right", "icon chev-sm")), list);
          let key = "";
          const update = () => {
            const nextKey = JSON.stringify([entry.passed, entry.retrying, entry.results]);
            if (key === nextKey) return;
            key = nextKey;
            const total = entry.results.length;
            const passedCount = entry.results.filter((item) => item.ok).length;
            const phase = entry.retrying ? "running" : entry.passed ? "ok" : "fail";
            if (node.firstChild) node.firstChild.replaceWith(statusIcon(phase));
            else node.prepend(statusIcon(phase));
            title.textContent = entry.skill ? `Skill checks · /${entry.skill}` : "Skill checks";
            count.className = "skill-badge " + (entry.passed ? "checks" : "warn");
            count.textContent = entry.retrying
              ? `${passedCount}/${total} passed · fixing`
              : `${passedCount}/${total} passed`;
            if (!entry.passed) card.open = true;
            list.replaceChildren(...entry.results.map((item) => el("li", { "data-ok": String(Boolean(item.ok)) },
              el("span", { className: "skill-check-mark", text: item.ok ? "✓" : "!" }),
              el("div", {}, el("span", { text: item.label }),
                item.detail ? el("span", { className: "skill-check-detail", text: item.detail }) : null))));
          };
          node.append(statusIcon("running"), card);
          row = { node, update };
        } else if (entry.type === "text" || entry.type === "memory") {
          const info = entry.type === "memory";
          const node = el("li", { className: "step-note" },
            el("span", { className: "step-icon note" }, icon(info ? "brain" : "chat")),
            el("div", { className: "agent-note" }, info ? "Saved to memory: " : null, entry.text));
          row = { node };
        } else row = { node: legacyEntry(entry) };
        rows.set(entry, row);
      }
      row.update?.(waiting);
      return row;
    }

    function groupFor(entries) {
      const first = entries[0];
      let group = groups.get(first.entry);
      if (!group) {
        const title = el("span");
        const outcome = el("span", { className: "batch-outcome" });
        const list = el("ol", { className: "timeline batch-timeline" });
        const details = el("details", { className: "tool-step batch-step" },
          el("summary", {}, title, outcome, icon("chevron-right", "icon chev-sm")), list);
        const node = el("li", { className: "step-batch" }, statusIcon("running"), details);
        group = { node, list, title, outcome };
        groups.set(first.entry, group);
      }
      const active = entries.some(({ entry, waiting }) => entry.state === "running" && !waiting);
      const failed = entries.filter(({ entry }) => actionState(entry) === "fail").length;
      const blocked = entries.filter(({ entry }) => ["declined", "cancelled"].includes(entry.state)).length;
      const waiting = entries.some((action) => action.waiting);
      const phase = active ? "running" : failed ? "fail" : waiting ? "waiting" : blocked ? "declined" : "ok";
      if (phase !== group.phase) {
        group.phase = phase;
        group.node.firstChild.replaceWith(statusIcon(phase));
      }
      const title = (active ? "Running " : "") + entries.length + (entries.length === 1 ? " action" : " actions");
      if (group.title.textContent !== title) group.title.textContent = title;
      const outcome = [failed && `${failed} failed`, blocked && `${blocked} skipped`].filter(Boolean).join(" · ");
      if (group.outcome.textContent !== outcome) group.outcome.textContent = outcome;
      group.outcome.dataset.level = failed ? "error" : "info";
      syncChildren(group.list, entries.map(({ node }) => node));
      return group.node;
    }

    function render() {
      const pending = run.entries.some((entry) => entry.type === "approval" && !entry.decision);
      const isOpen = open || pending;
      root.dataset.open = String(isOpen);
      body.hidden = badges.hidden = !isOpen;
      summary.setAttribute("aria-expanded", String(isOpen));
      // Paused on an approval: a still shield in the warn color, not a spinner that suggests work in progress.
      const waiting = run.state === "working" && run.entries.some((entry) => entry.type === "approval" && !entry.decision);
      if (glyph.dataset.waiting !== String(waiting) && state === run.state) {
        glyph.dataset.waiting = String(waiting);
        summary.dataset.waiting = String(waiting);
        glyph.replaceChildren(waiting ? icon("shield") : spinner());
      }
      if (state !== run.state) {
        state = run.state;
        root.dataset.state = summary.dataset.state = state;
        glyph.dataset.waiting = String(waiting);
        summary.dataset.waiting = String(waiting);
        glyph.replaceChildren(waiting ? icon("shield") : state === "working" ? spinner() : icon(state === "complete" ? "check" : "alert"));
        if (state !== "working") {
          clearInterval(timer);
          timer = 0;
        }
      }
      ensureTimer();
      label.textContent = summaryText(run, Date.now());
      if (!isOpen) return;
      const badgeData = [run.workspace, run.mode, run.notes, run.web, run.usage?.tokens, run.usage?.steps];
      const nextBadges = JSON.stringify(badgeData);
      if (nextBadges !== badgesKey) {
        badgesKey = nextBadges;
        badges.replaceChildren(...[
          el("span", { className: "badge" }, icon("folder"), run.workspace || "No folder"),
          run.workspace ? el("span", { className: "badge" }, icon("shield"), MODE_LABELS[run.mode] || run.mode) : null,
          run.notes ? el("span", { className: "badge", title: "Standing instructions loaded from the workspace" }, icon("note"), run.notes) : null,
          el("span", { className: "badge" }, icon("globe"), run.web ? "Web" : "No web"),
          run.usage?.steps ? el("span", { className: "badge", title: (run.usage.compactions || 0) + " context compactions" }, run.usage.steps + (run.usage.steps === 1 ? " model step" : " model steps")) : null,
        ].filter(Boolean));
      }
      // The checklist is the model's own plan. Until it writes one, the timeline shows it thinking; no stand-in
      // checklist is drawn. While the run works, the plan stays pinned above the thinking and actions below it.
      if (run.plan !== planKey || planState !== state) {
        planKey = run.plan;
        planState = state;
        plan.replaceChildren(...(run.plan.length ? [planCard(run.plan, "Plan", state === "working")] : []));
        plan.className = run.plan.length && state === "working" ? "plan-pin" : "";
      }
      const nextNotes = run.workingNotes || [];
      if (nextNotes !== notesKey) {
        notesKey = nextNotes;
        if (nextNotes.length) {
          const wasOpen = notesSlot.querySelector("details")?.open ?? false;
          notesSlot.replaceChildren(
            el("details", { className: "working-notes", open: wasOpen },
              el("summary", {}, icon("brain"), el("span", { text: `Working notes · ${nextNotes.length}` }), icon("chevron-right", "icon chev-sm")),
              el("ul", {}, ...nextNotes.map((item) => el("li", {},
                item.file ? el("code", { text: item.file }) : null,
                el("span", { text: item.text }))))),
          );
        } else {
          notesSlot.replaceChildren();
        }
      }

      let batch = [];
      let lastToolRow;
      const lastTool = run.entries.findLast((entry) => entry.type === "tool");
      const items = [];
      const flush = () => { if (batch.length) items.push(groupFor(batch)); batch = []; };
      for (const entry of run.entries) {
        const waiting = pending && entry === lastTool;
        const row = rowFor(entry, waiting);
        if (entry.type === "tool") {
          lastToolRow = row.node;
          batch.push({ entry, node: row.node, waiting });
          continue;
        }
        if (entry.type === "approval" && entry.decision && lastToolRow) {
          if (row.card.parentNode !== lastToolRow) lastToolRow.append(row.card);
          continue;
        }
        // Pending approvals stay actionable outside closed batches. Notes and steering end a batch.
        flush();
        items.push(row.node);
      }
      flush();
      if (state === "working" && !pending && !lastLiveThinking(run) && lastTool?.state !== "running" && !run.draft.trim()) {
        const planning = !run.plan.length && !run.entries.some((entry) => entry.type === "tool");
        // Name the plan step in progress so the card says what Pipkin is doing, not just that it is busy.
        const activeStep = run.plan.find((step) => step.status === "in_progress")?.text;
        const nextText = planning ? "Planning the first step…"
          : activeStep ? "Working on: " + activeStep
          : (run.modelPhase || "Working") + "…";
        if (busyText.textContent !== nextText) busyText.textContent = nextText;
        items.push(busyRow);
      }
      syncChildren(timeline, items);
    }

    /* The elapsed time ticks on its own. It keeps running while this card is off screen (another chat is open or the
       window is covered), so the time is right when you come back; it stops only when the run ends. */
    function ensureTimer() {
      if (timer || run.state !== "working") return;
      timer = setInterval(() => {
        if (run.state !== "working") {
          clearInterval(timer);
          timer = 0;
          render();
        } else if (root.isConnected) {
          label.textContent = summaryText(run, Date.now());
        }
      }, 1000);
    }

    render();
    return {
      element: root,
      render,
      collapse() { open = false; render(); },
    };
  }

  /* Other views (the Studio canvas) follow runs through this event; the run object is shared, not copied. */
  function announce(run, phase) {
    try { document.dispatchEvent(new CustomEvent("pipkin-run", { detail: { run, phase } })); } catch { /* no DOM */ }
  }

  window.PipkinAgent = {
    createRun,
    apply(run, event) {
      const wasWorking = run.state === "working";
      const info = apply(run, event);
      // Streamed "stopped" / "result" events end the run inside apply(); report that as a finish too.
      announce(run, wasWorking && run.state !== "working" ? "finish" : "update");
      return info;
    },
    finish(run, state, message) { finish(run, state, message); announce(run, "finish"); },
    mount(run, options) { const view = mount(run, options); if (run?.version === 2) announce(run, "show"); return view; },
    MODE_LABELS,
  };
})();
