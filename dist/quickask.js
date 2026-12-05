"use strict";

/* Quick Ask card: the small floating box next to a screen selection. The native shell owns the capture and the
   window; this page owns the conversation. Shell → page: window.QuickAsk.start/update/focus/dismiss/escape/
   permission/error. Page → shell: {type: "quickask", action: ready|sent|resize|drag|close|open-settings|
   check-permission|relaunch|recapture}. */
(() => {
  const { el, icon, renderMarkdown, copyText, reducedMotion } = window.PipkinUI;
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
    ollama: "ready",
    modelsLoaded: false,
    messages: [],           // [{role, content, thinking?, stopped?, label?}]
    live: null,             // {content, thinking, started, status}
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
    state.live = { content: "", thinking: "", started: performance.now(), status: "loading" };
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
      }
      await stream({ question: text, think: canThink() ? state.think : false, model: state.model });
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
    state.live = { content: "", thinking: "", started: performance.now(), status: "loading" };
    render();
    const mine = epoch;
    try {
      await stream({ question: "", retry: true, think: canThink() ? state.think : false, model: state.model });
    } catch (error) {
      if (mine === epoch) failBeforeAnswer(error, false);
    }
  }

  function restoreReplaced() {
    if (state.replaced) state.messages.push(state.replaced);
    state.replaced = null;
  }

  function failBeforeAnswer(error, first) {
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
    state.error = ERRORS[error?.code] || error?.message || "Something went wrong. Try again.";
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
      live.status = "thinking";
      live.thinking += event.content || "";
      scheduleRender();
    } else if (event.type === "delta") {
      live.status = "answering";
      live.content += event.content || "";
      scheduleRender();
    } else if (event.type === "done") {
      const message = event.message || { content: live.content };
      if (message.content) state.replaced = null;
      restoreReplaced();
      if (message.content) state.messages.push({ role: "assistant", content: message.content, thinking: message.thinking || "",
        seconds: Math.max(1, Math.round((performance.now() - live.started) / 1000)) });
      if (event.title) state.title = event.title;
      finishStream();
      return true;
    } else if (event.type === "error") {
      // A retry that stops or fails gives back the finished answer it was replacing (the server keeps it too).
      const partial = state.replaced ? "" : event.message?.content || live.content;
      restoreReplaced();
      if (partial) state.messages.push({ role: "assistant", content: partial, thinking: event.message?.thinking || live.thinking, stopped: true });
      if (event.code === "stopped") state.notice = "Stopped.";
      else state.error = ERRORS[event.code] || event.error || ERRORS.ollama_error;
      finishStream();
      return true;
    }
    return false;
  }

  function finishStream() {
    state.live = null;
    state.controller = null;
    state.phase = state.messages.some((m) => m.role === "assistant") ? "answered" : "compose";
    render();
    focusInput();
  }

  function stop() {
    if (!busy() || !state.threadId) return;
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
      el("div", { className: "qa-footer" }, modelPicker(), thinkToggle(), el("span", { className: "qa-spacer" }), sendButton()));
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
      const command = "ollama pull qwen3-vl:4b";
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
    renderMarkdown(body, message.content);
    const parts = [];
    if (message.thinking) {
      parts.push(el("details", { className: "qa-thought" }, el("summary", {}, message.seconds ? `Thought for ${message.seconds} s` : "Thoughts"),
        el("div", { className: "qa-thought-text" }, message.thinking)));
    }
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

  function liveTurn() {
    liveStatus = el("div", { className: "qa-status", role: "status", "aria-live": "polite" });
    liveBody = el("div", { className: "qa-answer md", "aria-busy": "true" });
    return el("div", { className: "qa-turn is-live" }, liveStatus, liveBody);
  }

  function updateLive() {
    if (!state.live || !liveBody) return;
    const stick = threadBox ? threadBox.scrollHeight - threadBox.scrollTop - threadBox.clientHeight < 40 : true;
    const live = state.live;
    const label = live.status === "loading" ? `Loading ${state.model}…`
      : live.status === "thinking" ? "Thinking…" : live.content ? "" : "Reading the image…";
    liveStatus.textContent = label;
    liveStatus.hidden = !label;
    if (live.content) renderMarkdown(liveBody, live.content);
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
    threadBox = liveBody = liveStatus = null;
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
    const height = Math.ceil(card.getBoundingClientRect().height);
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
    focus() { focusInput(); },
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
