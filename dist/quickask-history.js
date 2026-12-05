"use strict";

/* Quick Ask in the main window: the designated place to look back at past Quick Asks (and keep asking), plus the
   Quick Ask rows in Settings › General. The captures themselves happen in the native shell (shell/PipkinQuickAsk.m). */
(() => {
  const { el, icon, renderMarkdown, copyText, toast } = window.PipkinUI;
  const byId = (id) => document.getElementById(id);
  const nativeShell = window.webkit?.messageHandlers?.pipkin || null;
  const isMac = /Mac/.test(navigator.platform || navigator.userAgent);
  const dialog = byId("quickask-dialog");
  const list = byId("quickask-list");
  const pane = byId("quickask-thread");
  if (!dialog || !list || !pane) return;

  const state = {
    items: [],
    selected: null,       // id
    thread: null,         // full thread json
    models: [],
    model: "",
    think: false,
    live: null,
    controller: null,
    openId: null,         // thread the server has marked open for us
    replaced: null,       // answer a retry took off screen; put back if no new one arrives
    error: "",
    draft: "",
    shortcut: { label: "⌥⇧Space", enabled: true, available: false },
    narrowDetail: false,
  };

  async function api(path, body) {
    const response = await fetch(path, body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let payload = {};
    try { payload = await response.json(); } catch {}
    if (!response.ok) {
      const error = new Error(payload.error || "Something went wrong.");
      error.code = payload.code;
      throw error;
    }
    return payload;
  }
  const quietPost = (path) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});

  const relativeTime = (ms) => {
    const seconds = Math.max(0, (Date.now() - ms) / 1000);
    if (seconds < 60) return "just now";
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
    if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)} d ago`;
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  };

  /* ---------- List ---------- */
  async function refreshList() {
    try {
      const data = await api("/api/quickask/history");
      state.items = Array.isArray(data.items) ? data.items : [];
    } catch {
      state.items = [];
    }
    renderList();
    if (!state.selected && state.items.length && !narrow()) select(state.items[0].id);
    if (!state.items.length) renderThread();
    byId("quickask-clear").hidden = state.items.length < 2;
  }

  const narrow = () => window.matchMedia("(max-width: 680px)").matches;
  // Same auto-height as the card's input: one line up to five, then it scrolls.
  function grow(area) {
    const max = 5 * 21 + 18;
    area.style.height = "auto";
    area.style.height = Math.min(area.scrollHeight + 2, max) + "px";
    area.style.overflowY = area.scrollHeight + 2 > max ? "auto" : "hidden";
  }

  function renderList() {
    dialog.classList.toggle("is-empty", !state.items.length);
    if (!state.items.length) {
      const shortcut = state.shortcut.available ? state.shortcut.label : "";
      list.replaceChildren(el("div", { className: "qa-history-empty" },
        el("span", { className: "qa-history-empty-icon" }, icon("viewfinder")),
        el("strong", {}, "No Quick Asks yet."),
        el("p", {}, shortcut ? `Press ${shortcut} anywhere to ask about part of your screen.`
          : "Quick Ask works in the Pipkin app for Mac.")));
      return;
    }
    list.replaceChildren(...state.items.map((item) => {
      const active = item.id === state.selected;
      return el("button", {
        type: "button", className: "qa-history-item" + (active ? " is-active" : ""), role: "option",
        "aria-selected": String(active), dataset: { id: item.id }, onclick: () => select(item.id),
      },
      el("img", { className: "qa-history-thumb", alt: "", loading: "lazy", src: `/api/quickask/${item.id}/thumb` }),
      el("span", { className: "qa-history-text" },
        el("strong", {}, item.title || "Quick Ask"),
        el("small", {}, `${item.model} · ${relativeTime(item.updated)}`)));
    }));
  }

  /* ---------- Thread ---------- */
  async function loadModels() {
    try {
      const data = await api("/api/quickask/models");
      state.models = Array.isArray(data.models) ? data.models : [];
      state.think = Boolean(data.think);
      return data.default || "";
    } catch {
      state.models = [];
      return "";
    }
  }

  async function select(id) {
    if (state.selected === id && state.thread) return;
    leaveThread();
    state.selected = id;
    state.thread = null;
    state.error = "";
    state.draft = "";
    state.narrowDetail = true;
    renderList();
    renderThread();
    try {
      const [thread, fallback] = await Promise.all([api(`/api/quickask/${id}`), loadModels()]);
      if (state.selected !== id) return;
      state.thread = thread;
      state.model = state.models.some((m) => m.name === thread.model) ? thread.model : fallback;
    } catch {
      if (state.selected !== id) return;
      state.error = "This Quick Ask couldn't be opened.";
    }
    renderThread();
  }

  // Bumped when the view leaves a thread, so an /open still in flight knows to give the thread back.
  let visit = 0;

  /** Stop any reply and let the server unload the model this view loaded. */
  function leaveThread() {
    visit += 1;
    restoreReplaced();
    if (state.controller) {
      try { state.controller.abort(); } catch {}
    }
    if (state.live && state.selected) quietPost(`/api/quickask/${state.selected}/stop`);
    if (state.openId) quietPost(`/api/quickask/${state.openId}/close`);
    state.openId = null;
    state.live = null;
    state.controller = null;
  }

  const currentModel = () => state.models.find((m) => m.name === state.model);

  async function ask(retry = false) {
    const thread = state.thread;
    if (!thread || state.live) return;
    const question = retry ? "" : state.draft.trim();
    if (!retry && !question) return;
    if (!state.model) {
      state.error = "Quick Ask needs a vision model. Pull one with Ollama, for example qwen3-vl:8b-instruct.";
      renderThread();
      return;
    }
    state.error = "";
    const mine = visit;
    if (retry) {
      // The server keeps the old answer until a new one arrives; mirror that if none does.
      if (thread.messages[thread.messages.length - 1]?.role === "assistant") state.replaced = thread.messages.pop();
    } else {
      thread.messages.push({ role: "user", content: question, ts: Date.now() });
      state.draft = "";
    }
    state.live = { content: "", thinking: "", status: "loading" };
    renderThread();
    const controller = new AbortController();
    state.controller = controller;
    try {
      if (!state.openId) {
        await api(`/api/quickask/${thread.id}/open`, {});
        if (mine !== visit) {
          // The view moved on while opening. If it came back to this same thread (A → B → A) and hasn't opened it
          // itself, this open is now that visit's; otherwise give the thread back.
          if (state.selected === thread.id && !state.openId) state.openId = thread.id;
          else if (state.openId !== thread.id) quietPost(`/api/quickask/${thread.id}/close`);
          return;
        }
        state.openId = thread.id;
      }
      const think = currentModel()?.thinking ? state.think : false;
      const response = await fetch(`/api/quickask/${thread.id}/ask`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
        body: JSON.stringify(retry ? { question: "", retry: true, think, model: state.model } : { question, think, model: state.model }),
      });
      if (!response.ok || !response.body) {
        let payload = {};
        try { payload = await response.json(); } catch {}
        throw Object.assign(new Error(payload.error || "Something went wrong."), { code: payload.code });
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          finished = onEvent(thread, event) || finished;
        }
      }
      if (!finished) onEvent(thread, { type: "error", code: "ollama_error", message: null });
    } catch (error) {
      if (error.name === "AbortError" || mine !== visit) return;
      restoreReplaced();
      if (!retry && thread.messages[thread.messages.length - 1]?.role === "user") {
        state.draft = thread.messages.pop().content;
      }
      state.live = null;
      state.controller = null;
      state.error = error.code === "memory_critical" ? "Your Mac is low on memory. Close other apps or pick a smaller model."
        : error.code === "ollama_offline" ? "Ollama isn't running. Open Ollama, then try again."
        : error.message || "Something went wrong.";
      renderThread();
    }
  }

  function restoreReplaced() {
    if (state.replaced && state.thread) state.thread.messages.push(state.replaced);
    state.replaced = null;
  }

  let queued = false;
  function onEvent(thread, event) {
    const live = state.live;
    if (!live || state.thread !== thread) return true;
    if (event.type === "status") live.status = event.value;
    else if (event.type === "thinking") { live.status = "thinking"; live.thinking += event.content || ""; }
    else if (event.type === "delta") { live.status = "answering"; live.content += event.content || ""; }
    else if (event.type === "done" || event.type === "error") {
      let message = event.message || (live.content ? { role: "assistant", content: live.content, stopped: true } : null);
      // Only a finished retry replaces the old answer; a stopped or failed one gives it back.
      if (event.type === "done" && message?.content) state.replaced = null;
      else if (state.replaced) message = null;
      restoreReplaced();
      if (message?.content) thread.messages.push({ role: "assistant", ...message });
      if (event.title) thread.title = event.title;
      if (event.type === "error" && event.code !== "stopped") state.error = event.error || "The reply ended early. Try again, or switch models.";
      state.live = null;
      state.controller = null;
      renderThread();
      refreshList();
      return true;
    }
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => { queued = false; updateLive(); });
    }
    return false;
  }

  let liveBody = null;
  let liveStatus = null;
  let liveStatusLabel = null;
  let scroller = null;
  function updateLive() {
    if (!state.live || !liveBody) return;
    const stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    // Same live row as the floating card: typing dots and a shimmering label, updated in place.
    const label = state.live.status === "loading" ? `Loading ${state.model}…`
      : state.live.content ? "" : state.live.status === "thinking" ? "Thinking…" : "Reading the image…";
    if (liveStatusLabel.textContent !== label) liveStatusLabel.textContent = label;
    liveStatus.hidden = !label;
    liveBody.hidden = !state.live.content;
    if (state.live.content) renderMarkdown(liveBody, state.live.content, { streaming: true, card: true });
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  function renderThread() {
    liveBody = liveStatus = null;
    dialog.classList.toggle("is-detail", state.narrowDetail && Boolean(state.selected));
    if (!state.selected) {
      pane.replaceChildren(el("div", { className: "qa-history-placeholder" }, state.items.length ? "Choose a Quick Ask." : ""));
      return;
    }
    const thread = state.thread;
    const back = el("button", { type: "button", className: "button small qa-history-back", onclick: () => {
      state.narrowDetail = false;
      dialog.classList.remove("is-detail");
    } }, "← Back");
    if (!thread) {
      pane.replaceChildren(back, el("div", { className: "qa-history-placeholder" }, state.error || "Loading…"));
      return;
    }
    const remove = el("button", { type: "button", className: "icon-button small", title: "Delete", "aria-label": "Delete this Quick Ask",
      onclick: () => confirmDelete(thread.id) }, icon("trash"));
    const shot = el("button", { type: "button", className: "qa-history-shot", "aria-label": "View full screenshot",
      onclick: () => openLightbox(thread.id) },
      el("img", { alt: "The selected part of the screen", src: `/api/quickask/${thread.id}/image` }));
    const meta = el("div", { className: "qa-history-meta" },
      el("div", {}, el("strong", {}, thread.title || "Quick Ask"),
        el("small", {}, `${thread.model} · ${new Date(thread.created).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`)),
      remove);

    scroller = el("div", { className: "qa-history-scroll" }, shot);
    const lastAssistant = thread.messages.map((m) => m.role).lastIndexOf("assistant");
    thread.messages.forEach((message, index) => {
      if (message.role === "user") {
        scroller.append(el("div", { className: "qa-question" }, message.content || "What is this?"));
        return;
      }
      const body = el("div", { className: "qa-answer md" });
      renderMarkdown(body, message.content, { card: true });
      const parts = [body];
      if (message.thinking) parts.unshift(el("details", { className: "reasoning qa-thought" },
        el("summary", {}, icon("brain"), el("span", { className: "label" }, "Thought"), icon("chevron", "icon chev")),
        el("div", { className: "reasoning-text qa-thought-text" }, message.thinking)));
      const actions = [el("button", { type: "button", className: "qa-action", "aria-label": "Copy answer",
        onclick: (event) => copyText(message.content, event.currentTarget) }, icon("copy"), el("span", { className: "copy-label" }, "Copy"))];
      if (index === lastAssistant && !state.live) {
        actions.push(el("button", { type: "button", className: "qa-action", "aria-label": "Retry", onclick: () => ask(true) },
          icon("retry"), el("span", {}, "Retry")));
      }
      if (message.stopped) actions.unshift(el("span", { className: "qa-note" }, "Stopped."));
      parts.push(el("div", { className: "qa-actions" }, ...actions));
      scroller.append(el("div", { className: "qa-turn" }, ...parts));
    });
    if (state.live) {
      liveStatusLabel = el("span", { className: "qa-status-label" });
      liveStatus = el("div", { className: "qa-status", role: "status" },
        el("span", { className: "typing qa-typing", "aria-hidden": "true" }, el("i"), el("i"), el("i")), liveStatusLabel);
      liveBody = el("div", { className: "qa-answer md", "aria-busy": "true", hidden: true });
      scroller.append(el("div", { className: "qa-turn is-live" }, liveStatus, liveBody));
    }

    const missing = thread.model && state.model && thread.model !== state.model && !state.models.some((m) => m.name === thread.model);
    const select = el("select", { className: "qa-model-select", "aria-label": "Model", disabled: Boolean(state.live) || !state.models.length,
      onchange: (event) => { state.model = event.target.value; renderThread(); } },
      ...state.models.map((m) => el("option", { value: m.name, selected: m.name === state.model }, m.name)));
    const thinkButton = currentModel()?.thinking ? el("button", { type: "button", className: "qa-think" + (state.think ? " is-on" : ""),
      disabled: Boolean(state.live),
      "aria-pressed": String(state.think), title: "Slower, better for math, physics and multi-step reasoning",
      onclick: () => { state.think = !state.think; renderThread(); } }, icon("brain"), el("span", {}, "Think")) : null;
    const input = el("textarea", { className: "qa-input", rows: 1, placeholder: "Ask a follow-up…", "aria-label": "Follow-up",
      oninput: (event) => { state.draft = event.target.value; sendButton.disabled = !state.draft.trim(); grow(event.target); },
      onkeydown: (event) => {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          ask();
        }
      } });
    input.value = state.draft;
    requestAnimationFrame(() => grow(input));
    const sendButton = state.live
      ? el("button", { type: "button", className: "qa-send is-stop", "aria-label": "Stop", onclick: () => quietPost(`/api/quickask/${thread.id}/stop`) }, icon("stop"))
      : el("button", { type: "button", className: "qa-send", "aria-label": "Send", disabled: !state.draft.trim(), onclick: () => ask() }, icon("up"));
    const composer = el("div", { className: "qa-composer" }, input,
      el("div", { className: "qa-footer" },
        el("label", { className: "qa-model", title: state.model }, select, icon("chevron", "icon qa-model-chevron")),
        thinkButton, el("span", { className: "qa-spacer" }), sendButton));
    const notes = [];
    if (missing) notes.push(el("p", { className: "qa-history-note" }, `${thread.model} isn't installed. Using ${state.model}.`));
    if (!state.models.length) notes.push(el("p", { className: "qa-history-note" }, "No vision model is installed. Run ollama pull qwen3-vl:8b-instruct in Terminal to keep asking."));
    if (state.error) notes.push(el("div", { className: "qa-banner", role: "alert" }, icon("alert"), el("span", {}, state.error)));
    const keep = pane.querySelector(".qa-history-scroll");
    const keepTop = keep?.scrollTop;
    pane.replaceChildren(back, meta, scroller, ...notes, composer);
    scroller.scrollTop = state.live ? scroller.scrollHeight : keepTop ?? 0;
    if (state.live) updateLive();
  }

  /* ---------- Delete, clear, lightbox ---------- */
  const confirmDialog = byId("quickask-confirm");
  function confirm(heading, body, action) {
    byId("quickask-confirm-heading").textContent = heading;
    byId("quickask-confirm-text").textContent = body;
    byId("quickask-confirm-go").textContent = action;
    confirmDialog.returnValue = "";
    confirmDialog.showModal();
    return new Promise((resolve) => confirmDialog.addEventListener("close", () => resolve(confirmDialog.returnValue === "go"), { once: true }));
  }

  async function confirmDelete(id) {
    if (!await confirm("Delete this Quick Ask?", "The screenshot and conversation will be permanently deleted.", "Delete")) return;
    if (state.selected === id) leaveThread();
    try {
      await api(`/api/quickask/${id}/delete`, {});
    } catch {
      toast("Couldn't delete this Quick Ask. Try again.");
      await refreshList();
      return;
    }
    const index = state.items.findIndex((item) => item.id === id);
    state.items = state.items.filter((item) => item.id !== id);
    const next = state.items[Math.min(index, state.items.length - 1)];
    state.selected = null;
    state.thread = null;
    renderList();
    if (next) select(next.id);
    else renderThread();
    toast("Quick Ask deleted");
  }

  byId("quickask-clear")?.addEventListener("click", async () => {
    const count = state.items.length;
    if (!await confirm(`Delete all ${count} Quick Asks?`, "Every screenshot and conversation will be permanently deleted.", "Delete all")) return;
    leaveThread();
    let failed = 0;
    for (const item of [...state.items]) {
      try { await api(`/api/quickask/${item.id}/delete`, {}); } catch { failed += 1; }
    }
    state.selected = null;
    state.thread = null;
    await refreshList();
    renderThread();
    toast(failed ? `${failed === 1 ? "1 Quick Ask" : `${failed} Quick Asks`} couldn't be deleted. Try again.` : "Quick Asks deleted");
  });

  const lightbox = byId("quickask-lightbox");
  function openLightbox(id) {
    byId("quickask-lightbox-image").src = `/api/quickask/${id}/image`;
    lightbox.showModal();
  }
  lightbox?.addEventListener("click", () => lightbox.close());
  lightbox?.addEventListener("cancel", (event) => event.stopPropagation());

  /* ---------- Opening ---------- */
  function open() {
    if (dialog.open) return;
    state.selected = null;
    state.thread = null;
    state.narrowDetail = false;
    dialog.showModal();
    renderList();
    renderThread();
    refreshList();
    requestShortcut();
  }
  dialog.addEventListener("close", () => {
    leaveThread();
    state.selected = null;
    state.thread = null;
  });
  window.addEventListener("focus", () => { if (dialog.open) refreshList(); });
  byId("open-quickask")?.addEventListener("click", open);
  byId("quickask-start")?.addEventListener("click", () => {
    dialog.close();
    nativeShell?.postMessage({ type: "quickask-start" });
  });

  /* ---------- Settings › General ---------- */
  const setting = byId("quickask-setting");
  const toggle = byId("setting-quickask");
  const shortcutButton = byId("quickask-shortcut");
  const shortcutError = byId("quickask-shortcut-error");
  let recording = false;

  function requestShortcut() {
    if (nativeShell && isMac) nativeShell.postMessage({ type: "quickask-shortcut", action: "get" });
  }

  function renderShortcut() {
    const info = state.shortcut;
    if (setting) setting.hidden = !info.available;
    if (toggle) toggle.checked = info.enabled;
    if (shortcutButton) {
      shortcutButton.disabled = !info.enabled;
      shortcutButton.dataset.recording = String(recording);
      shortcutButton.replaceChildren(...(recording ? [el("span", {}, "Press keys…")]
        : [...info.label.replace("Space", " Space").trim().split(/(?=[⌃⌥⇧⌘])|\s/).filter(Boolean)].map((key) => el("kbd", {}, key))));
    }
    const hint = byId("quickask-hint");
    if (hint) hint.textContent = info.available && info.enabled
      ? `Ask a local model about any part of your screen. Press ${info.label} anywhere.`
      : "Ask a local model about any part of your screen.";
    byId("quickask-start").hidden = !(info.available && info.enabled);
    const row = byId("open-quickask");
    if (row) row.title = info.available && info.enabled ? `Quick Ask (${info.label})` : "Quick Ask";
  }

  /** Called by the native shell with the current shortcut state. */
  function onShortcut(info) {
    if (!info || typeof info !== "object") return;
    const wasRecording = recording;
    recording = false;
    state.shortcut = { ...state.shortcut, ...info };
    if (shortcutError) {
      shortcutError.textContent = info.ok === false && info.error ? info.error.replace(/^That shortcut/, info.label ? `${info.label}` : "That shortcut") : "";
      shortcutError.hidden = !shortcutError.textContent;
    }
    renderShortcut();
    if (wasRecording && info.ok) toast(`Quick Ask shortcut: ${info.label}`);
    if (!dialog.open) renderList();
  }

  toggle?.addEventListener("change", () => nativeShell?.postMessage({ type: "quickask-shortcut", action: "enable", value: toggle.checked }));
  byId("quickask-shortcut-reset")?.addEventListener("click", () => {
    recording = false;
    nativeShell?.postMessage({ type: "quickask-shortcut", action: "reset" });
  });
  shortcutButton?.addEventListener("click", () => {
    recording = !recording;
    renderShortcut();
  });
  document.addEventListener("keydown", (event) => {
    if (!recording) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      recording = false;
      renderShortcut();
      return;
    }
    if (["Shift", "Alt", "Control", "Meta"].includes(event.key)) return;
    nativeShell?.postMessage({ type: "quickask-shortcut", action: "set", code: event.code,
      alt: event.altKey, shift: event.shiftKey, ctrl: event.ctrlKey, meta: event.metaKey });
  }, true);

  // Reloading or closing the page must give back a thread this view opened (its model can then unload).
  window.addEventListener("pagehide", () => leaveThread());

  window.PipkinQuickAskHistory = { open, onShortcut, refresh: refreshList };
  if (setting) setting.hidden = true;
  requestShortcut();
})();
