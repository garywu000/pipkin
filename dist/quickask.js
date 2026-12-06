"use strict";

/* Quick Ask card: the small floating box next to a screen selection. The native shell owns the capture and the
   window; this page owns the conversation. Shell → page: window.QuickAsk.start/update/focus/dismiss/escape/
   permission/error. Page → shell: {type: "quickask", action: ready|sent|resize|drag|close|open-settings|
   check-permission|relaunch|recapture}. */
(() => {
  const { el, icon, renderMarkdown, copyText, reducedMotion, formatDuration } = window.PipkinUI;
  const root = document.querySelector("main.qa");
  const SETTINGS_KEY = "pipkin-settings";
  const PALETTES = ["lumen", "emerald", "ocean", "amber", "rose", "graphite"];
  const CHIPS = [
    { label: "Explain", prompt: "Explain what this shows.", tip: "Send now: explain what this shows" },
    { label: "Solve", prompt: "Solve this step by step and give the final answer.", tip: "Send now: solve it step by step" },
    { label: "Extract text", prompt: "Extract all the text exactly as written.", tip: "Send now: copy out all the text" },
  ];

  const state = {
    phase: "idle",          // idle | compose | answering | answered | permission
    capture: null,          // {image, thumbnail, width, height}
    threadId: null,
    title: "",
    models: [],
    model: "",
    think: false,
    brief: false,           // Brief mode: a short answer with a few one-line steps
    ollama: "ready",
    modelsLoaded: false,
    messages: [],           // [{role, content, thinking?, stopped?, label?}]
    live: null,             // {content, thinking, status, thinkingStarted, thinkingMs}
    controller: null,
    error: "",
    notice: "",             // muted note, e.g. "Stopped."
    draft: "",
    stillBlocked: false,
    enterToSend: true,
  };

  // Bumped whenever the card is reset, so work started for an earlier card can tell it no longer applies.
  let epoch = 0;

  const shell = (action, extra = {}) => {
    try { window.webkit?.messageHandlers?.pipkin?.postMessage({ type: "quickask", action, ...extra }); } catch {}
  };

  /* ---------- Settings shared with the main window (same origin, same storage) ---------- */
  function applySettings() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {}; } catch {}
    const html = document.documentElement;
    if (saved.theme === "light" || saved.theme === "dark") html.dataset.theme = saved.theme;
    else html.removeAttribute("data-theme");
    if (PALETTES.includes(saved.palette) && saved.palette !== "lumen") html.dataset.palette = saved.palette;
    else html.removeAttribute("data-palette");
    const reduce = saved.reduceMotion === "on" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) html.dataset.motion = "reduce";
    else html.removeAttribute("data-motion");
    state.enterToSend = saved.enterToSend !== false;
  }
  window.addEventListener("storage", (event) => { if (event.key === SETTINGS_KEY) { applySettings(); render(); } });

  /* ---------- Server ---------- */
  async function api(path, body) {
    const response = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(payload.error || "Something went wrong.");
      error.code = payload.code || "http_" + response.status;
      throw error;
    }
    return payload;
  }

  function quietPost(path) {
    try {
      fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});
    } catch {}
  }

  async function loadModels() {
    try {
      const data = await api("/api/quickask/models");
      state.ollama = data.ollama || "ready";
      state.models = Array.isArray(data.models) ? data.models : [];
      if (!state.models.some((m) => m.name === state.model)) state.model = data.default || state.models[0]?.name || "";
      state.think = Boolean(data.think);
      state.brief = Boolean(data.brief);
    } catch {
      state.ollama = "offline";
      state.models = [];
    }
    state.modelsLoaded = true;
    render();
  }

  const currentModel = () => state.models.find((m) => m.name === state.model);
  const canThink = () => Boolean(currentModel()?.thinking);
  const busy = () => state.phase === "answering";

  /* ---------- Messages ---------- */
  const ERRORS = {
    memory_critical: "Your Mac is low on memory. Close other apps or pick a smaller model.",
    not_vision: "That model can't read images. Pick another model.",
    ollama_offline: "Ollama isn't running. Open Ollama, then click Try again.",
    busy: "Still answering. Wait for it to finish or press Stop.",
    model_glitch: "The reply ended early. Try again, or switch models.",
    ollama_error: "The reply ended early. Try again, or switch models.",
    too_long: "The answer ran out of room. Select a smaller part, or ask about one part at a time.",
  };

  async function send(question, label) {
    if (busy() || !state.model) return;
    const first = !state.threadId;
    if (first && !state.capture) return;
    const text = (question ?? "").trim();
    if (!first && !text) return;
    state.error = "";
    state.captureError = false;
    state.notice = "";
    state.messages.push({ role: "user", content: text, label: label || "" });
    if (first) state.title = label || text || "Quick Ask";
    state.draft = "";
    state.phase = "answering";
    state.stopRequested = false;
    startLive();
    if (first) shell("sent");
    render();
    const mine = epoch;
    try {
      if (first) {
        const created = await api("/api/quickask", {
          image: state.capture.image, thumbnail: state.capture.thumbnail,
          width: state.capture.width, height: state.capture.height, model: state.model,
        });
        if (mine !== epoch) {
          // The card was closed while the capture was saving: nothing was asked, so don't keep it.
          quietPost(`/api/quickask/${created.id}/delete`);
          return;
        }
        state.threadId = created.id;
        if (state.stopRequested) {
          // Stop was pressed while the capture was saving: don't ask.
          const stopped = new Error("Stopped.");
          stopped.code = "stopped";
          throw stopped;
        }
      }
      await stream({ question: text, think: canThink() ? state.think : false, brief: state.brief, model: state.model });
    } catch (error) {
      if (mine === epoch) failBeforeAnswer(error, first);
    }
  }

  async function retry() {
    if (busy() || !state.threadId) return;
    const last = state.messages[state.messages.length - 1];
    // The server keeps the old answer until a new one arrives; put it back here too if none does.
    state.replaced = last?.role === "assistant" ? state.messages.pop() : null;
    state.error = "";
    state.captureError = false;
    state.notice = "";
    state.phase = "answering";
    state.stopRequested = false;
    startLive();
    render();
    const mine = epoch;
    try {
      await stream({ question: "", retry: true, think: canThink() ? state.think : false, brief: state.brief, model: state.model });
    } catch (error) {
      if (mine === epoch) failBeforeAnswer(error, false);
    }
  }

  function startLive() {
    stopClock();
    state.live = { content: "", thinking: "", status: "loading", thinkingStarted: null, thinkingMs: null };
  }

  /* Thinking clock: ticks the "Thinking · 12s" label like the main chat, and freezes when the answer starts. */
  let clock = 0;
  function startClock() {
    if (!clock) clock = setInterval(tickClock, 250);
  }
  function stopClock() {
    if (clock) clearInterval(clock);
    clock = 0;
  }
  function tickClock() {
    const live = state.live;
    if (!live || live.thinkingStarted === null || live.thinkingMs !== null || !liveTime) return;
    const text = " · " + formatDuration(performance.now() - live.thinkingStarted, false);
    if (liveTime.textContent !== text) liveTime.textContent = text;
  }
  function freezeClock(live) {
    if (live && live.thinkingStarted !== null && live.thinkingMs === null) {
      live.thinkingMs = Math.max(0, performance.now() - live.thinkingStarted);
    }
    stopClock();
  }

  function restoreReplaced() {
    if (state.replaced) state.messages.push(state.replaced);
    state.replaced = null;
  }

  function failBeforeAnswer(error, first) {
    stopClock();
    state.live = null;
    state.controller = null;
    restoreReplaced();
    if (error?.name === "AbortError") return;
    const hasAnswer = state.messages.some((m) => m.role === "assistant" && m.content);
    if (first && !hasAnswer) {
      // Nothing was answered: don't keep an empty Quick Ask in history. Put the question back to try again.
      const asked = state.messages.pop();
      if (state.threadId) quietPost(`/api/quickask/${state.threadId}/delete`);
      state.threadId = null;
      state.draft = asked?.label ? "" : asked?.content || "";
      state.phase = "compose";
    } else {
      if (state.messages[state.messages.length - 1]?.role === "user" && !first) {
        const asked = state.messages.pop();
        state.draft = asked?.content || "";
      }
      state.phase = hasAnswer ? "answered" : "compose";
    }
    if (error?.code === "stopped") state.notice = "Stopped.";
    else state.error = ERRORS[error?.code] || error?.message || "Something went wrong. Try again.";
    if (error?.code === "ollama_offline") state.ollama = "offline";
    render();
  }

  async function stream(body) {
    const controller = new AbortController();
    state.controller = controller;
    const response = await fetch(`/api/quickask/${state.threadId}/ask`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      let payload = {};
      try { payload = await response.json(); } catch {}
      const error = new Error(payload.error || "Something went wrong.");
      error.code = payload.code;
      throw error;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        finished = handleEvent(event) || finished;
      }
    }
    if (!finished) handleEvent({ type: "error", code: "ollama_error", error: "", message: state.live?.content ? { content: state.live.content, stopped: true } : null });
  }

  /** Returns true for the stream's final event. */
  function handleEvent(event) {
    const live = state.live;
    if (!live) return event.type === "done" || event.type === "error";
    if (event.type === "status") {
      live.status = event.value;
      scheduleRender();
    } else if (event.type === "thinking") {
      if (live.thinkingStarted === null && !live.content) {
        live.thinkingStarted = performance.now();
        startClock();
      }
      live.status = "thinking";
      live.thinking += event.content || "";
      scheduleRender();
    } else if (event.type === "delta") {
      freezeClock(live);
      live.status = "answering";
      live.content += event.content || "";
      scheduleRender();
    } else if (event.type === "done") {
      freezeClock(live);
      const thoughtOpen = Boolean(liveThought?.open);
      const message = event.message || { content: live.content };
      if (message.content) state.replaced = null;
      restoreReplaced();
      if (message.content) state.messages.push({ role: "assistant", content: message.content, thinking: message.thinking || "",
        thinkingMs: live.thinkingMs, thoughtOpen });
      if (event.title) state.title = event.title;
      finishStream();
      return true;
    } else if (event.type === "error") {
      freezeClock(live);
      const thoughtOpen = Boolean(liveThought?.open);
      // A retry that stops or fails gives back the finished answer it was replacing (the server keeps it too).
      const partial = state.replaced ? "" : event.message?.content || live.content;
      restoreReplaced();
      if (partial) state.messages.push({ role: "assistant", content: partial, thinking: event.message?.thinking || live.thinking,
        thinkingMs: live.thinkingMs, thoughtOpen, stopped: true });
      if (event.code === "stopped") state.notice = "Stopped.";
      else state.error = ERRORS[event.code] || event.error || ERRORS.ollama_error;
      finishStream();
      return true;
    }
    return false;
  }

  function finishStream() {
    stopClock();
    state.live = null;
    state.controller = null;
    state.phase = state.messages.some((m) => m.role === "assistant") ? "answered" : "compose";
    render();
    focusInput();
  }

  function stop() {
    if (!busy()) return;
    state.stopRequested = true;
    if (!state.threadId) return;
    quietPost(`/api/quickask/${state.threadId}/stop`);
  }

  /** Close the card: stop, tell the server (it unloads the model), reset. */
  function close({ notifyShell = true } = {}) {
    if (state.phase === "idle") {
      if (notifyShell) shell("close");
      return;
    }
    const id = state.threadId;
    if (state.controller) {
      try { state.controller.abort(); } catch {}
    }
    // The server keeps whatever was answered, even mid-reply, and drops a thread that never got an answer.
    if (id) quietPost(`/api/quickask/${id}/close`);
    reset();
    if (notifyShell) shell("close");
  }

  function reset() {
    stopClock();
    Object.assign(state, {
      phase: "idle", capture: null, threadId: null, title: "", messages: [], live: null, controller: null,
      error: "", notice: "", draft: "", stillBlocked: false, replaced: null, captureError: false,
    });
    epoch += 1;
    root.replaceChildren();
  }

  /* ---------- Rendering ---------- */
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      updateLive();
    });
  }

  let card = null;
  let input = null;
  let threadBox = null;
  let liveBody = null;
  let liveStatus = null;
  let liveStatusLabel = null;
  let liveThought = null;
  let liveLabel = null;
  let liveTime = null;
  let liveThoughtText = null;
  let liveRendered = "";

  function closeButton() {
    return el("button", { type: "button", className: "qa-icon-button qa-close", "aria-label": "Close", title: "Close (Esc)",
      onclick: () => close() }, icon("x"));
  }

  function header() {
    const children = [];
    if (state.phase === "compose" || state.phase === "permission") {
      children.push(el("span", { className: "qa-mark" }, icon("viewfinder")),
        el("span", { className: "qa-heading" }, "Quick Ask"), el("span", { className: "beta-tag qa-beta" }, "Beta"));
    } else {
      if (state.capture?.thumbnail) {
        children.push(el("img", { className: "qa-thumb", alt: "", src: "data:image/jpeg;base64," + state.capture.thumbnail }));
      }
      children.push(el("span", { className: "qa-title", title: state.title }, state.title || "Quick Ask"));
    }
    children.push(el("span", { className: "qa-spacer" }), closeButton());
    return el("header", { className: "qa-header", onmousedown: (event) => {
      if (event.button === 0 && !event.target.closest("button")) shell("drag");
    } }, ...children);
  }

  function modelPicker() {
    const select = el("select", { className: "qa-model-select", "aria-label": "Model", disabled: busy() || !state.models.length,
      onchange: (event) => { state.model = event.target.value; render(); } },
      ...state.models.map((m) => el("option", { value: m.name, selected: m.name === state.model }, m.name)));
    return el("label", { className: "qa-model", title: state.model }, select, icon("chevron", "icon qa-model-chevron"));
  }

  function thinkToggle() {
    if (!canThink()) return null;
    return el("button", { type: "button", className: "qa-think" + (state.think ? " is-on" : ""), "aria-pressed": String(state.think),
      disabled: busy(), title: "Slower, better for math, physics and multi-step reasoning",
      onclick: () => { state.think = !state.think; render(); } }, icon("brain"), el("span", {}, "Think"));
  }

  function briefToggle() {
    return el("button", { type: "button", className: "qa-think qa-brief" + (state.brief ? " is-on" : ""), "aria-pressed": String(state.brief),
      disabled: busy(), title: "A short answer: a few one-line steps and the result",
      onclick: () => { state.brief = !state.brief; render(); } }, icon("bolt"), el("span", {}, "Brief"));
  }

  function sendButton() {
    if (busy()) {
      return el("button", { type: "button", className: "qa-send is-stop", "aria-label": "Stop", title: "Stop", onclick: stop }, icon("stop"));
    }
    const first = !state.threadId;
    const disabled = !state.model || (!first && !state.draft.trim());
    return el("button", { type: "button", className: "qa-send", "aria-label": "Send", title: "Send", disabled,
      onclick: () => send(input?.value || "") }, icon("up"));
  }

  function composer(first) {
    const placeholder = first
      ? (state.enterToSend ? "Ask about this, or just press Return" : "Ask about this, or press ⌘Return")
      : "Ask a follow-up…";
    input = el("textarea", { className: "qa-input", rows: 1, placeholder, "aria-label": first ? "Question" : "Follow-up",
      disabled: busy() || !state.model,
      oninput: (event) => { state.draft = event.target.value; grow(event.target); syncSend(); },
      onkeydown: onInputKey });
    input.value = state.draft;
    const chips = first ? el("div", { className: "qa-chips" }, ...CHIPS.map((chip) => el("button", {
      type: "button", className: "qa-chip", title: chip.tip, disabled: !state.model,
      onclick: () => send(chip.prompt, chip.label),
    }, chip.label))) : null;
    return el("div", { className: "qa-composer" + (first ? " is-first" : "") }, input, chips,
      el("div", { className: "qa-footer" }, modelPicker(), thinkToggle(), briefToggle(), el("span", { className: "qa-spacer" }), sendButton()));
  }

  function syncSend() {
    const old = card?.querySelector(".qa-send");
    if (old && !busy()) old.replaceWith(sendButton());
  }

  function grow(area) {
    const max = 5 * 21 + 18;
    area.style.height = "auto";
    area.style.height = Math.min(area.scrollHeight + 2, max) + "px";
    area.style.overflowY = area.scrollHeight + 2 > max ? "auto" : "hidden";
  }

  function onInputKey(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      const wantSend = state.enterToSend ? !event.shiftKey : (event.metaKey || event.ctrlKey);
      if (wantSend) {
        event.preventDefault();
        send(input.value);
      }
    }
  }

  function banner() {
    if (!state.error) return null;
    // A failed capture can't be fixed from the card: offer a fresh one.
    const again = state.captureError ? el("button", { type: "button", className: "qa-banner-action",
      onclick: () => { close({ notifyShell: false }); shell("recapture"); } }, "Capture again") : null;
    return el("div", { className: "qa-banner", role: "alert" }, icon("alert"), el("span", {}, state.error), again);
  }

  function emptyState() {
    if (!state.modelsLoaded) return el("div", { className: "qa-empty qa-loading" }, el("span", { className: "qa-dots" }), "Checking models…");
    if (state.ollama === "offline") {
      return el("div", { className: "qa-empty" },
        el("p", {}, "Ollama isn't running. Open Ollama, then click Try again."),
        el("button", { type: "button", className: "qa-button", onclick: () => { state.modelsLoaded = false; render(); loadModels(); } }, "Try again"));
    }
    if (!state.models.length) {
      const command = "ollama pull qwen3-vl:8b-instruct";
      const copy = el("button", { type: "button", className: "qa-icon-button", "aria-label": "Copy command", title: "Copy",
        onclick: (event) => copyText(command, event.currentTarget) }, icon("copy"));
      return el("div", { className: "qa-empty" },
        el("p", {}, "Quick Ask needs a vision model. Open Terminal and run:"),
        el("div", { className: "qa-command" }, el("code", {}, command), copy),
        el("p", { className: "qa-muted" }, "Then click Check again."),
        el("button", { type: "button", className: "qa-button", onclick: () => { state.modelsLoaded = false; render(); loadModels(); } }, "Check again"));
    }
    return null;
  }

  function turn(message, index, last) {
    if (message.role === "user") {
      const text = message.label || message.content || "What is this?";
      return el("div", { className: "qa-question" }, text);
    }
    const body = el("div", { className: "qa-answer md" });
    renderMarkdown(body, message.content, { card: true });
    const parts = [];
    if (message.thinking) parts.push(thoughtBlock(message.thinking, message.thinkingMs, message.thoughtOpen));
    parts.push(body);
    if (last && !busy()) {
      const copy = el("button", { type: "button", className: "qa-action", "aria-label": "Copy answer",
        onclick: (event) => copyText(message.content, event.currentTarget) }, icon("copy"), el("span", { className: "copy-label" }, "Copy"));
      const again = el("button", { type: "button", className: "qa-action", "aria-label": "Retry", onclick: retry },
        icon("retry"), el("span", {}, "Retry"));
      const note = state.notice ? el("span", { className: "qa-note" }, state.notice) : null;
      parts.push(el("div", { className: "qa-actions" }, note, copy, again));
    }
    return el("div", { className: "qa-turn", dataset: { index: String(index) } }, ...parts);
  }

  /** The main chat's thinking disclosure: "Thought · 1m 29s", opens to the reasoning. */
  function thoughtBlock(thinking, thinkingMs, open = false) {
    const time = el("span", { className: "thinking-time" },
      Number.isFinite(thinkingMs) ? " · " + formatDuration(thinkingMs) : "");
    return el("details", { className: "reasoning qa-thought", open: Boolean(open) },
      el("summary", {}, icon("brain"), el("span", { className: "label" }, "Thought"), time, icon("chevron", "icon chev")),
      el("div", { className: "reasoning-text qa-thought-text" }, thinking));
  }

  /* The live turn is built once per render and then only updated in place, so the dots, the shimmer and the
     clock keep running smoothly instead of restarting on every streamed chunk. */
  function liveTurn() {
    liveStatusLabel = el("span", { className: "qa-status-label" });
    liveStatus = el("div", { className: "qa-status", role: "status", "aria-live": "polite" },
      el("span", { className: "typing qa-typing", "aria-hidden": "true" }, el("i"), el("i"), el("i")), liveStatusLabel);
    liveLabel = el("span", { className: "label" }, "Thinking");
    liveTime = el("span", { className: "thinking-time" });
    liveThoughtText = el("div", { className: "reasoning-text qa-thought-text" });
    liveThought = el("details", { className: "reasoning qa-thought live", hidden: true },
      el("summary", {}, icon("brain"), liveLabel, liveTime, icon("chevron", "icon chev")), liveThoughtText);
    liveBody = el("div", { className: "qa-answer md", "aria-busy": "true", hidden: true });
    liveRendered = "";
    // Holds the Copy/Retry row's space while answering, so the card doesn't jump when the answer finishes.
    const reserve = el("div", { className: "qa-actions qa-actions-reserve", "aria-hidden": "true" });
    return el("div", { className: "qa-turn is-live" }, liveStatus, liveThought, liveBody, reserve);
  }

  function updateLive() {
    if (!state.live || !liveBody) return;
    const stick = threadBox ? threadBox.scrollHeight - threadBox.scrollTop - threadBox.clientHeight < 40 : true;
    const live = state.live;
    const waiting = !live.thinking && !live.content;
    liveStatus.hidden = !waiting;
    if (waiting) {
      const label = live.status === "loading" ? `Loading ${state.model}…` : "Reading the image…";
      if (liveStatusLabel.textContent !== label) liveStatusLabel.textContent = label;
    }
    liveThought.hidden = !live.thinking;
    if (live.thinking) {
      const thinkingNow = !live.content;
      liveThought.classList.toggle("live", thinkingNow);
      const head = thinkingNow ? "Thinking" : "Thought";
      if (liveLabel.textContent !== head) liveLabel.textContent = head;
      if (thinkingNow) tickClock();
      else if (Number.isFinite(live.thinkingMs)) liveTime.textContent = " · " + formatDuration(live.thinkingMs);
      const shown = liveThoughtText.textContent;
      if (shown !== live.thinking) {
        const follow = liveThoughtText.scrollHeight - liveThoughtText.scrollTop - liveThoughtText.clientHeight < 32;
        if (live.thinking.startsWith(shown)) liveThoughtText.append(live.thinking.slice(shown.length));
        else liveThoughtText.textContent = live.thinking;
        if (follow) liveThoughtText.scrollTop = liveThoughtText.scrollHeight;
      }
    }
    liveBody.hidden = !live.content;
    if (live.content && live.content !== liveRendered) {
      liveRendered = live.content;
      renderMarkdown(liveBody, live.content, { streaming: true, card: true });
    }
    if (stick && threadBox) threadBox.scrollTop = threadBox.scrollHeight;
  }

  function render() {
    if (state.phase === "idle") {
      root.replaceChildren();
      return;
    }
    const keepScroll = threadBox ? threadBox.scrollTop : 0;
    const wasBottom = threadBox ? threadBox.scrollHeight - threadBox.scrollTop - threadBox.clientHeight < 40 : true;
    const focused = document.activeElement === input;
    const selection = focused ? [input.selectionStart, input.selectionEnd] : null;
    threadBox = liveBody = liveStatus = liveStatusLabel = liveThought = liveLabel = liveTime = liveThoughtText = null;
    const sections = [header()];

    if (state.phase === "permission") {
      const actions = [
        el("button", { type: "button", className: "qa-button is-primary", onclick: () => shell("open-settings") }, "Open System Settings"),
        el("button", { type: "button", className: "qa-button", onclick: () => shell("check-permission") }, "Try again"),
      ];
      const body = [
        el("div", { className: "qa-permission-icon" }, icon("shield")),
        el("h2", { className: "qa-permission-title" }, "Pipkin needs Screen Recording to see what you select."),
        el("p", { className: "qa-muted" }, "Turn on Pipkin in System Settings › Privacy & Security › Screen & System Audio Recording, then quit and reopen Pipkin if macOS asks. You may need to allow it again after an update."),
        el("div", { className: "qa-row" }, ...actions),
      ];
      if (state.stillBlocked) {
        body.push(el("div", { className: "qa-still", role: "status" },
          el("span", {}, "Still blocked. If you just turned it on, quit and reopen Pipkin."),
          el("button", { type: "button", className: "qa-button", onclick: () => shell("relaunch") }, "Quit & Reopen")));
      }
      sections.push(el("section", { className: "qa-permission" }, ...body));
    } else if (state.phase === "compose") {
      const empty = emptyState();
      sections.push(banner());
      // No image (the capture failed): only the error and its Capture again button make sense.
      sections.push(empty || (state.capture ? composer(true) : null));
    } else {
      threadBox = el("div", { className: "qa-thread" });
      const lastAssistant = state.messages.map((m) => m.role).lastIndexOf("assistant");
      state.messages.forEach((message, index) => threadBox.append(turn(message, index, index === lastAssistant)));
      if (state.live) threadBox.append(liveTurn());
      sections.push(threadBox, banner(), composer(false));
    }
    const fresh = !card;
    card = el("section", { className: "qa-card" + (fresh ? " qa-enter" : ""), dataset: { phase: state.phase } }, ...sections.filter(Boolean));
    root.replaceChildren(card);
    if (input) grow(input);
    if (state.live) updateLive();
    if (threadBox) threadBox.scrollTop = wasBottom ? threadBox.scrollHeight : keepScroll;
    if (focused && input && !input.disabled) {
      input.focus();
      if (selection) input.setSelectionRange(selection[0], selection[1]);
    }
    reportSize();
  }

  function focusInput() {
    requestAnimationFrame(() => { if (input && !input.disabled) input.focus(); });
  }

  /* ---------- Size: the native window follows the card's height ---------- */
  let lastHeight = 0;
  function reportSize(instant = false) {
    if (!card) return;
    // offsetHeight is the layout height; getBoundingClientRect would include the enter animation's
    // scale(.96) and leave the window a few percent short once the animation ends.
    const height = card.offsetHeight;
    if (!height || Math.abs(height - lastHeight) < 1) return;
    lastHeight = height;
    shell("resize", { height, instant });
  }
  new ResizeObserver(() => reportSize()).observe(root);

  /* ---------- Keyboard ---------- */
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (event.target instanceof HTMLSelectElement) return;
    const open = document.querySelector("details[open]");
    if (open && open.contains(event.target)) return;
    event.preventDefault();
    if (busy()) stop();
    else close();
  });

  /* ---------- API for the native shell ---------- */
  window.QuickAsk = {
    start(capture) {
      applySettings();
      if (state.threadId) close({ notifyShell: false });
      reset();
      card = null;
      lastHeight = 0;
      state.capture = capture;
      state.phase = "compose";
      state.modelsLoaded = false;
      render();
      loadModels();
      focusInput();
    },
    update(capture) {
      state.capture = capture;
      if (state.phase !== "compose") return;
      render();
      focusInput();
    },
    focus() {
      focusInput();
      lastHeight = 0;   // the window was just placed: make sure it matches the page
      reportSize(true);
    },
    escape() {
      if (busy()) stop();
      else close();
    },
    dismiss() { close({ notifyShell: false }); card = null; },
    permission(options = {}) {
      applySettings();
      const again = state.phase === "permission" && options.stillBlocked;
      if (state.threadId) close({ notifyShell: false });
      reset();
      if (!again) card = null;
      lastHeight = 0;
      state.phase = "permission";
      state.stillBlocked = Boolean(options.stillBlocked);
      render();
    },
    error(options = {}) {
      state.error = options.message || "Couldn't capture the screen. Try again, or check Screen Recording in System Settings.";
      state.captureError = true;
      if (state.phase === "idle") state.phase = "compose";
      render();
    },
  };

  applySettings();
  if (reducedMotion()) document.documentElement.dataset.motion = "reduce";
  shell("ready");
})();
