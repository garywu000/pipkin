"use strict";

/*
 * Conversation mode (beta): talk with Pipkin hands-free.
 * Listen → notice the end of speech → transcribe on this device (the dictation engine) → a normal Chat turn →
 * speak the reply with the computer's own on-device voices → listen again.
 * The microphone stays open (unless muted): talking over Pipkin interrupts it. While Pipkin's own voice plays, a
 * possible interruption first ducks its volume and is confirmed only if the sound persists, so echo from the
 * speakers doesn't cut it off (voice-turns.js decides; this file does the audio and UI).
 * Chat only: no Agent work, no connector writes, no spoken approvals. Every turn is saved as a normal chat.
 */
(() => {
  const { el, icon } = window.PipkinUI;
  const Turns = () => window.PipkinVoiceTurns;
  const RING_CHUNKS = 24;       // ~1 s of recent audio, enough for any pre-roll the detector asks for
  const DUCK_GAIN = 0.12;       // Pipkin's volume while checking whether the user is talking over it
  const metrics = [];           // per-turn timings for window.PipkinVoice.getMetrics(), in memory only

  let deps = null;
  let session = null;
  let opening = false;
  let previewing = false;
  let openGeneration = 0;
  let natural = null;  // status of the natural (Kokoro) voice pack
  let naturalPoll = 0;
  const byId = (id) => document.getElementById(id);

  const settings = () => {
    const s = deps.getSettings();
    return { enabled: s.voiceConversation === true, voice: s.voiceName || "", rate: Number(s.voiceRate) || 1,
      volume: Number.isFinite(Number(s.voiceVolume)) ? Math.min(1, Math.max(0, Number(s.voiceVolume))) : 0.8,
      speaker: s.voiceSpeaker !== false, bargeIn: s.voiceBargeIn !== false };
  };

  /* ---------- Voices: on-device only ---------- */
  function localVoices() {
    if (!("speechSynthesis" in window)) return [];
    return speechSynthesis.getVoices().filter((voice) => voice.localService);
  }

  /* Premium / Enhanced / Natural system voices sound far more human than the compact defaults. */
  function quality(voice) {
    const label = `${voice.name} ${voice.voiceURI}`.toLowerCase();
    if (/premium|natural|neural/.test(label)) return 3;
    if (/enhanced/.test(label)) return 2;
    if (/compact|eloquence|novelty|bells|bubbles|cellos|whisper|zarvox|trinoids|organ|bad news|good news|jester|superstar|wobble|boing|bahh|albert|fred|junior|ralph|kathy|grandma|grandpa|rocko|shelley|flo|reed|sandy/.test(label)) return -1;
    return 1;
  }

  function chosenVoice() {
    const voices = localVoices();
    const wanted = settings().voice.startsWith("kokoro:") ? "" : settings().voice;
    const lang = (navigator.language || "en").slice(0, 2);
    const ranked = voices.filter((v) => v.lang.startsWith(lang)).sort((a, b) => quality(b) - quality(a) || (b.default - a.default));
    return voices.find((v) => v.voiceURI === wanted) || ranked[0] || voices[0] || null;
  }

  function voiceLabel(voice) {
    const q = quality(voice);
    return `${voice.name}${q >= 2 && !/premium|enhanced|natural/i.test(voice.name) ? " (high quality)" : ""} · ${voice.lang}`;
  }

  const NON_LATIN_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Thai}\p{Script=Greek}]/u;
  const ABBREVIATIONS = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|No|Fig|Jan|Feb|Mar|Apr|Aug|Sept|Sep|Oct|Nov|Dec|[A-Za-z]|e\.g|i\.e|a\.m|p\.m|U\.S|U\.K)\.$/i;

  /* Turn Markdown into words worth saying. Code, tables, LaTeX and links stay on screen. */
  function speakable(markdown) {
    return String(markdown || "")
      .replace(/```[\s\S]*?(```|$)/g, " (the code is on screen) ")
      .replace(/<think>[\s\S]*?(<\/think>|$)/g, " ")
      .replace(/\$\$[\s\S]*?\$\$/g, " (the formula is on screen) ")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, " a link ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s*[-*_]{3,}\s*$/gm, " ")
      .replace(/^\s*\|.*\|\s*$/gm, " ")
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/[*_~#]+/g, "")
      .replace(/\p{Extended_Pictographic}/gu, " ")
      .replace(/\s+/g, " ");
  }

  /* ---------- Natural voice (Kokoro, on this device) ---------- */
  async function naturalPost(path, body = {}, signal) {
    const response = await fetch("/api/voice/natural/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "The natural voice isn't available right now.");
    }
    return response;
  }

  async function refreshNatural() {
    try {
      natural = await (await naturalPost("status")).json();
    } catch {
      natural = null;
    }
    if (deps) renderSettings();
    clearTimeout(naturalPoll);
    if (natural?.download?.state === "downloading") naturalPoll = setTimeout(refreshNatural, 800);
    return natural;
  }

  /* The natural voice to use, or null for the system voice. Natural is the default once it's installed. */
  function naturalChoice() {
    if (!natural?.engine || !natural.installed) return null;
    const wanted = settings().voice;
    if (wanted.startsWith("kokoro:")) {
      const id = wanted.slice(7);
      return natural.voices.some((v) => v.id === id) ? id : natural.default;
    }
    return wanted ? null : natural.default;
  }

  async function naturalAudio(text, voice, context, signal, rate = settings().rate) {
    const response = await naturalPost("speak", { text, voice, speed: rate }, signal);
    const bytes = await response.arrayBuffer();
    if (signal?.aborted || context.state === "closed") throw new DOMException("Aborted", "AbortError");
    return context.decodeAudioData(bytes);
  }

  /* ---------- Session ---------- */
  async function open() {
    if (session || opening) return;
    if (previewing) { deps.announce("Wait for the voice preview to finish.", true); return; }
    if (window.PipkinDictation.active) {
      deps.announce("Finish or cancel dictation before starting a conversation.", true);
      return;
    }
    const busyMsg = deps.busyReason?.() || (deps.isBusy() ? "Finish the current reply before starting a conversation." : null);
    if (busyMsg) {
      deps.announce(busyMsg, true);
      return;
    }
    opening = true;
    const attempt = ++openGeneration;
    try {
      if (!("speechSynthesis" in window) || !localVoices().length) {
        // Voices load asynchronously the first time.
        await new Promise((resolve) => {
          if (!("speechSynthesis" in window)) return resolve();
          const done = () => { speechSynthesis.removeEventListener("voiceschanged", done); resolve(); };
          speechSynthesis.addEventListener("voiceschanged", done);
          setTimeout(done, 800);
        });
      }
      await window.PipkinDictation.ensureStatus();
      if (attempt !== openGeneration) return;
      if (!window.PipkinDictation.ready()) {
        deps.announce("Conversation mode uses your dictation model. Download one in Settings › Voice first.", true);
        deps.openSettings("tab-voice");
        return;
      }
      await refreshNatural();
      if (attempt !== openGeneration || !settings().enabled || deps.isBusy() || window.PipkinDictation.active) return;
      const warmVoice = naturalChoice();
      if (warmVoice) void naturalPost("warm", { voice: warmVoice }).catch(() => {});
      session = { gen: 0, phase: "starting", muted: false, you: "", pipkin: "", spoken: 0, queue: 0, replyEnded: false,
        capture: null, controller: null, startedAt: performance.now(), saidUpTo: 0, energy: 0, micLevel: 0,
        lines: [], playing: null, output: null, analyser: null, speech: null };
      deps.composer.dataset.voice = "on";
      byId("voice-overlay").hidden = false;
      byId("voice-speed").value = String(settings().rate);
      startVisuals();
      render();
      const current = session;
      await startCapture(current);
      if (session === current) listen();
    } catch (error) {
      if (attempt === openGeneration) {
        close();
        deps.announce(micProblem(error), true);
      }
    } finally {
      opening = false;
    }
  }

  function close() {
    openGeneration += 1;
    if (!session) return;
    const current = session;
    session = null;
    current.gen += 1;
    current.controller?.abort();
    current.replyController?.abort();
    clearTimeout(current.listenTimer);
    if (current.capture) cancelSpeculation(current.capture);
    current.pendingStream?.getTracks().forEach((track) => track.stop());
    stopNatural(current);
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    void current.output?.close().catch(() => {});
    if (current.capture) {
      current.capture.node.port.onmessage = null;
      current.capture.stream.getTracks().forEach((track) => track.stop());
      void current.capture.context.close().catch(() => {});
    }
    delete deps.composer.dataset.voice;
    byId("voice-overlay").hidden = true;
    stopVisuals();
  }

  function micProblem(error) {
    const where = deps.isMac ? "System Settings › Privacy & Security › Microphone" : "Settings › Privacy & security › Microphone";
    if (error?.name === "NotAllowedError" || error?.name === "SecurityError") return `Pipkin can't use the microphone. Allow Pipkin in ${where}.`;
    if (error?.name === "NotFoundError") return "No microphone found.";
    return "Couldn't start the microphone.";
  }

  async function startCapture(current) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    // Honour a mute pressed while permission was pending, and let close() stop this stream during setup.
    for (const track of stream.getAudioTracks()) track.enabled = !current.muted;
    current.pendingStream = stream;
    if (session !== current) stream.getTracks().forEach((track) => track.stop());
    let context;
    try {
      if (session !== current) return;
      context = new AudioContext();
      if (context.state === "suspended") await context.resume();
      await context.audioWorklet.addModule("/dictation-worklet.js");
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, "pipkin-capture");
      const mute = context.createGain();
      mute.gain.value = 0;
      source.connect(node).connect(mute).connect(context.destination);
      if (session !== current) return;
      current.capture = { stream, context, node, ring: [], utterance: null, spec: null, mode: null,
        detector: Turns().createDetector() };
      node.port.onmessage = ({ data }) => { if (session === current && data instanceof Float32Array) onAudio(data); };
      for (const track of stream.getAudioTracks()) track.addEventListener("ended", () => { if (session === current) { close(); deps.announce("The microphone was disconnected.", true); } });
    } finally {
      current.pendingStream = null;
      if (!current.capture) {
        stream.getTracks().forEach((track) => track.stop());
        if (context) void context.close().catch(() => {});
      }
    }
  }

  /* Turn-taking on ~42 ms chunks. The detector (voice-turns.js) decides; this keeps the audio and acts on events. */
  function detectorMode(s) {
    if (s.muted) return "off";
    if (s.capture?.utterance) return "listen";
    if (s.phase === "listening" || s.phase === "hearing") return "listen";
    if (["thinking", "speaking", "transcribing"].includes(s.phase) && settings().bargeIn) return "barge";
    return "off";
  }

  function syncDetector(s) {
    const cap = s.capture;
    if (!cap) return;
    const mode = detectorMode(s);
    if (cap.mode === mode) return;
    cap.mode = mode;
    cap.detector.reset(mode);
    if (s.ducked && mode !== "barge") restoreVolume(s);
  }

  /* RMS of Pipkin's own output right now: a number for Web Audio playback, 0 when silent, null when unknown. */
  // The analyser holds 2048 samples (~43 ms at 48 kHz), the same span as one mic chunk. A short decaying envelope
  // keeps the echo estimate up across word gaps and the room's reverb tail after a sentence ends.
  const outputData = new Float32Array(2048);
  function playbackLevel(s) {
    const line = s.playing;
    if (line?.systemSpeaking) return null;  // a system voice: its level can't be measured
    let rms = 0;
    if (line?.source && s.analyser) {
      s.analyser.getFloatTimeDomainData(outputData);
      let sum = 0;
      for (let i = 0; i < outputData.length; i += 2) sum += outputData[i] * outputData[i];
      rms = Math.sqrt(sum / (outputData.length / 2));
    }
    s.playEnv = Math.max(rms, (s.playEnv || 0) * 0.7);
    if (s.playEnv < 0.002) s.playEnv = 0;
    // The analyser and the mic chunk aren't sample-aligned, so while audio is really playing never report silence:
    // that keeps interruptions on the duck-and-check path instead of the direct one.
    if (line?.source && !line.ended) s.playEnv = Math.max(s.playEnv, 0.003);
    // While a sentence is still being synthesized nothing is playing, so speech can interrupt directly.
    return s.playEnv;
  }

  function onAudio(chunk) {
    const s = session;
    if (!s?.capture) return;
    const cap = s.capture;
    let sum = 0;
    for (let i = 0; i < chunk.length; i += 2) sum += chunk[i] * chunk[i];
    const rms = Math.sqrt(sum / (chunk.length / 2));
    cap.ring.push(chunk);
    if (cap.ring.length > RING_CHUNKS) cap.ring.shift();
    if (cap.utterance) {
      cap.utterance.chunks.push(chunk);
      cap.utterance.samples += chunk.length;
    }
    s.micLevel = s.muted || !(s.phase === "listening" || s.phase === "hearing") ? 0 : rms;
    if (cap.mode === "off" || cap.mode === null) return;
    const event = cap.detector.push(rms, (chunk.length / cap.context.sampleRate) * 1000, cap.mode === "barge" ? playbackLevel(s) : 0);
    if (!event) return;
    if (event.type === "start") {
      beginUtterance(s, event.preRollChunks);
      s.phase = "hearing";
      render();
    } else if (event.type === "duck") {
      duckVolume(s);
    } else if (event.type === "restore") {
      restoreVolume(s);
    } else if (event.type === "barge") {
      bargeIn(s, event.preRollChunks);
    } else if (event.type === "speculate") {
      speculate(s);
    } else if (event.type === "resume") {
      cancelSpeculation(cap);
    } else if (event.type === "end" && cap.utterance) {
      const utterance = cap.utterance;
      // A speculative transcript is only good if nothing but quiet followed it, not even a soft final word.
      const spec = event.reason === "quiet" && cap.spec && quietAfter(cap, cap.spec.count) ? cap.spec : null;
      if (!spec) cancelSpeculation(cap);
      cap.utterance = null;
      cap.spec = null;
      s.mark = { speechEnd: performance.now() };
      void heard(utterance, spec);
    }
  }

  function quietAfter(cap, from) {
    const limit = Math.max(0.006, cap.detector.state.floor * 1.6);
    return cap.utterance.chunks.slice(from).every((chunk) => {
      let sum = 0;
      for (let i = 0; i < chunk.length; i += 2) sum += chunk[i] * chunk[i];
      return Math.sqrt(sum / (chunk.length / 2)) < limit;
    });
  }

  function beginUtterance(s, count) {
    const chunks = s.capture.ring.slice(-Math.max(1, count));
    s.capture.utterance = { chunks, samples: chunks.reduce((n, c) => n + c.length, 0) };
    // Already in listen mode inside the detector; keep the bookkeeping in step so render() doesn't reset it.
    s.capture.mode = "listen";
  }

  /* Transcribe what's been said so far while waiting to be sure the user has finished. */
  function speculate(s) {
    const cap = s.capture;
    if (!cap.utterance) return;
    cancelSpeculation(cap);
    const controller = new AbortController();
    const promise = transcribe(cap.utterance.chunks.slice(), cap.context.sampleRate, controller.signal);
    promise.catch(() => {});
    cap.spec = { controller, promise, count: cap.utterance.chunks.length };
  }

  function cancelSpeculation(cap) {
    cap.spec?.controller.abort();
    cap.spec = null;
  }

  /* The engine handles one recording at a time; a just-cancelled speculation may still be finishing. */
  async function transcribe(chunks, rate, signal) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return (await window.PipkinDictation.transcribe(chunks, rate, signal)).trim();
      } catch (error) {
        if (attempt >= 8 || signal.aborted || !/still transcribing/i.test(error?.message || "")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
  }

  function duckVolume(s) {
    if (!s.gain || !s.output) return;
    s.ducked = true;
    s.playEnv = 0;  // measure the lowered output from here on, not the louder level from before the duck
    s.gain.gain.cancelScheduledValues(s.output.currentTime);
    s.gain.gain.setTargetAtTime(DUCK_GAIN * settings().volume, s.output.currentTime, 0.012);
  }

  function restoreVolume(s) {
    s.ducked = false;
    if (!s.gain || !s.output) return;
    s.gain.gain.cancelScheduledValues(s.output.currentTime);
    s.gain.gain.setTargetAtTime(settings().volume, s.output.currentTime, 0.03);
  }

  /* The user talked over Pipkin: stop it (with a quick fade) and keep recording from just before they started. */
  function bargeIn(s, count) {
    const wasSpeaking = s.phase === "speaking";
    // Talking again before Pipkin has said anything continues the same turn: keep the words already recorded.
    const earlier = s.phase === "transcribing" ? s.lastUtterance : null;
    stopReply(s, { fade: true });
    s.notice = "";
    s.recoil = performance.now();
    metrics.push({ at: Date.now(), bargeIn: wasSpeaking ? "speaking" : s.phase });
    if (metrics.length > 20) metrics.shift();
    beginUtterance(s, count);
    if (earlier) {
      const utterance = s.capture.utterance;
      utterance.chunks = [...earlier.chunks, ...utterance.chunks];
      utterance.samples += earlier.samples;
    }
    s.phase = "hearing";
    render();
  }

  function listen() {
    if (!session) return;
    session.phase = "listening";
    session.resumePending = false;
    if (session.capture) {
      cancelSpeculation(session.capture);
      session.capture.utterance = null;
      session.capture.mode = null;  // forces a detector reset in render()
    }
    render();
  }

  async function heard(utterance, spec = null) {
    const s = session;
    const gen = ++s.gen;
    const mark = s.mark || { speechEnd: performance.now() };
    s.lastUtterance = utterance;
    s.phase = "transcribing";
    render();
    s.controller = new AbortController();
    const signal = s.controller.signal;
    let text = "";
    try {
      if (spec) {
        // The speculative transcript covers the whole utterance: only quiet followed it.
        signal.addEventListener("abort", () => spec.controller.abort(), { once: true });
        try {
          text = await spec.promise;
        } catch (error) {
          if (signal.aborted || error?.name === "AbortError") throw error;
          text = await transcribe(utterance.chunks, s.capture.context.sampleRate, signal);  // retry with the full recording
        }
      } else {
        text = await transcribe(utterance.chunks, s.capture.context.sampleRate, signal);
      }
      mark.transcript = performance.now();
    } catch (error) {
      if (session !== s || gen !== s.gen || error?.name === "AbortError") return;
      s.notice = error.message || "Couldn't transcribe that.";
      listen();
      return;
    }
    if (session !== s || gen !== s.gen) return;
    if (text.replace(/[^\p{L}\p{N}]/gu, "").length < 2) {
      listen();
      return;
    }
    s.you = text;
    s.notice = "";
    s.pipkin = "";
    s.spoken = 0;
    s.queuedPrefix = "";
    s.speechRevised = false;
    s.saidUpTo = 0;
    s.replyEnded = false;
    s.phase = "thinking";
    s.mark = mark;
    render();
    // An interrupted reply may still be closing; the next turn starts only once it has settled.
    const prior = s.replyPending;
    if (prior) {
      await prior.then(() => {}, () => {});
      if (session !== s || gen !== s.gen) return;
    }
    const observer = {
      delta: (answer) => {
        if (session !== s || gen !== s.gen) return;
        mark.firstText ??= performance.now();
        onReply(answer, false);
      },
      end: (answer, failed) => {
        if (session !== s || gen !== s.gen || s.replyEnded) return;
        s.replyEnded = true;
        if (answer === null || !String(answer || "").trim()) {
          s.pipkin = s.pipkin || "That reply didn't finish. Try again, or type instead.";
          render();
          maybeListen(gen);
          return;
        }
        onReply(answer, true);
      },
    };
    try {
      s.replyController = new AbortController();
      const pending = Promise.resolve(deps.send(text, observer, s.replyController.signal));
      pending.catch(() => {});
      s.replyPending = pending;
      try { await pending; }
      finally { if (s.replyPending === pending) s.replyPending = null; }
    } catch (error) {
      if (session !== s || gen !== s.gen) return;
      s.notice = error.message;
      s.replyEnded = true;
      render();
      setTimeout(() => { if (session === s && gen === s.gen) listen(); }, 1200);
    }
  }

  /* Sentence-sized chunks for the voice; the first one may stop at a clause so Pipkin starts talking sooner. */
  const speechChunks = (text, finished, options) => Turns().speechChunks(text, finished, options);

  function onReply(answer, finished) {
    const s = session;
    const plain = speakable(answer);
    s.pipkin = plain;
    // Never speak a stale suffix when the model revises an earlier part of its streamed reply.
    if (s.queuedPrefix && !plain.startsWith(s.queuedPrefix)) {
      stopNatural(s);
      if ("speechSynthesis" in window) speechSynthesis.cancel();
      s.queue = 0;
      s.speechRevised = true;
      s.notice = "The reply changed while streaming. The final text is in the chat.";
    }
    if (!s.speechRevised) {
      for (const chunk of speechChunks(plain.slice(s.spoken), finished, { first: s.spoken === 0 })) {
        const start = s.spoken;
        s.spoken += chunk.length;
        s.queuedPrefix = plain.slice(0, s.spoken);
        say(chunk, s.gen, start);
      }
    } else if (finished) {
      s.saidUpTo = plain.length;
    }
    if (finished) maybeListen(s.gen);
    render();
  }

  function say(text, gen, start) {
    const s = session;
    const { rate, volume, speaker } = settings();
    const voice = chosenVoice();
    // Kokoro's bundled lexicons are English-only; fall back to system voice only for non-Latin scripts.
    const naturalVoice = NON_LATIN_SCRIPT.test(text) ? null : naturalChoice();
    if (speaker && volume && text.trim() && !voice && !naturalVoice) s.notice = "No suitable voice is available. The reply is still in the chat.";
    if (!text.trim() || !speaker || !volume || (!voice && !naturalVoice)) {
      s.saidUpTo = Math.max(s.saidUpTo, start + text.length);
      return;
    }
    s.lines.push({ text, start, end: start + text.length, gen, voice, naturalVoice, rate, volume });
    s.queue += 1;
    // If sentence #1 is already playing, immediately start synthesizing sentence #2 in parallel.
    if (s.playing && s.lines.length === 1) prefetch(s, s.lines[0]);
    void playNext(s);
  }

  function prefetch(s, line) {
    if (!line?.naturalVoice || line.audio) return;
    if (!s.output) {
      s.output = new AudioContext();
      s.analyser = s.output.createAnalyser();
      s.analyser.fftSize = 2048;  // ~43 ms at 48 kHz: the same span as one mic chunk
      s.gain = s.output.createGain();
      s.gain.connect(s.analyser).connect(s.output.destination);
    }
    if (!s.speech || s.speech.signal.aborted) s.speech = new AbortController();
    line.audio = naturalAudio(line.text, line.naturalVoice, s.output, s.speech.signal, line.rate).catch((error) => error);
  }

  async function playNext(s) {
    if (s.playing || session !== s) return;
    const line = s.lines.shift();
    if (!line) return;
    s.playing = line;
    const valid = () => session === s && line.gen === s.gen && s.playing === line;
    const done = () => {
      if (!valid()) return;
      clearTimeout(line.watchdog);
      clearInterval(line.timer);
      s.playing = null;
      s.saidUpTo = Math.max(s.saidUpTo, line.end);
      s.queue = Math.max(0, s.queue - 1);
      render();
      maybeListen(line.gen);
      void playNext(s);
    };
    try {
      prefetch(s, line);
      const buffer = line.audio ? await line.audio : null;
      if (!valid()) return;
      s.phase = "speaking";
      render();
      if (buffer instanceof AudioBuffer) {
        if (s.output.state === "suspended") await s.output.resume();
        if (!valid()) return;
        s.gain.gain.cancelScheduledValues(s.output.currentTime);
        s.gain.gain.setValueAtTime(settings().volume * (s.ducked ? DUCK_GAIN : 1), s.output.currentTime);
        noteFirstAudio(s, line.gen);
        const source = s.output.createBufferSource();
        source.buffer = buffer;
        source.connect(s.gain);
        source.onended = () => { line.ended = true; done(); };
        line.source = source;
        const began = s.output.currentTime;
        line.timer = setInterval(() => {
          if (!valid()) return;
          const progress = Math.min(1, (s.output.currentTime - began) / buffer.duration);
          s.saidUpTo = Math.max(s.saidUpTo, Math.round(line.start + progress * (line.end - line.start)));
          renderCaption();
        }, 120);
        source.start();
      } else if (line.voice && buffer?.name !== "AbortError") {
        if (line.naturalVoice) s.notice = "Natural voice unavailable for this sentence. Using the system voice.";
        const utterance = new SpeechSynthesisUtterance(line.text);
        utterance.voice = line.voice;
        utterance.lang = line.voice.lang;
        utterance.rate = Math.min(1.6, Math.max(0.7, line.rate));
        utterance.volume = settings().volume;
        utterance.onboundary = (event) => {
          if (!valid()) return;
          s.saidUpTo = Math.max(s.saidUpTo, line.start + event.charIndex + (event.charLength || 1));
          s.energy = 1;
          renderCaption();
        };
        utterance.onstart = () => { line.systemSpeaking = true; if (valid()) noteFirstAudio(s, line.gen); };
        utterance.onend = () => { line.systemSpeaking = false; done(); };
        utterance.onerror = () => { line.systemSpeaking = false; if (valid()) s.notice = "Voice playback failed. The reply is still in the chat."; done(); };
        line.watchdog = setTimeout(() => { if (valid()) { speechSynthesis.cancel(); done(); } }, Math.max(15000, line.text.length * 180));
        if (!settings().volume) { done(); return; }
        speechSynthesis.speak(utterance);
      } else {
        s.notice = "Voice unavailable for this sentence. The reply is still in the chat.";
        done();
        return;
      }
      // At most one sentence is synthesized ahead of playback.
      prefetch(s, s.lines[0]);
    } catch (error) {
      if (valid()) s.notice = "Voice playback failed. The reply is still in the chat.";
      done();
    }
  }

  function stopNatural(s, fade = false) {
    s.speech?.abort();
    s.speech = null;
    const playing = s.playing;
    s.playing = null;
    s.lines = [];
    s.ducked = false;
    if (playing) {
      clearTimeout(playing.watchdog);
      clearInterval(playing.timer);
      if (fade && playing.source && s.output && s.gain) {
        // A 60 ms fade avoids a click; the gain is reset before the next sentence plays.
        s.gain.gain.cancelScheduledValues(s.output.currentTime);
        s.gain.gain.setTargetAtTime(0, s.output.currentTime, 0.015);
        try { playing.source.stop(s.output.currentTime + 0.08); } catch { /* not started */ }
      } else {
        try { playing.source?.stop(); } catch { /* not started */ }
      }
    }
  }

  function noteFirstAudio(s, gen) {
    const mark = s.mark;
    if (!mark || mark.firstAudio || gen !== s.gen) return;
    mark.firstAudio = performance.now();
    const ms = (a, b) => (a && b ? Math.round(b - a) : null);
    metrics.push({ at: Date.now(), transcribeMs: ms(mark.speechEnd, mark.transcript), replyMs: ms(mark.transcript, mark.firstText),
      voiceMs: ms(mark.firstText, mark.firstAudio), totalMs: ms(mark.speechEnd, mark.firstAudio) });
    if (metrics.length > 20) metrics.shift();
  }

  function maybeListen(gen) {
    const s = session;
    if (!s || gen !== s.gen || !s.replyEnded || s.queue > 0 || s.resumePending) return;
    s.resumePending = true;
    clearTimeout(s.listenTimer);
    s.listenTimer = setTimeout(() => {
      s.resumePending = false;
      if (session === s && gen === s.gen && s.queue === 0) listen();
    }, 150);
  }

  /* Stop whatever Pipkin is doing for this turn. The cancelled reply request settles in the background; the next
     turn waits for it (see heard()). */
  function stopReply(s, { fade = false } = {}) {
    s.gen += 1;
    clearTimeout(s.listenTimer);
    s.resumePending = false;
    s.controller?.abort();
    s.replyController?.abort();
    if (s.capture) cancelSpeculation(s.capture);
    stopNatural(s, fade);
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    s.queue = 0;
    s.replyEnded = true;
  }

  function interrupt() {
    const s = session;
    if (!s || !["thinking", "speaking", "transcribing"].includes(s.phase)) return;
    stopReply(s, { fade: true });
    s.notice = "";
    listen();
  }

  function toggleMute() {
    if (!session) return;
    session.muted = !session.muted;
    for (const track of session.pendingStream?.getAudioTracks() || []) track.enabled = !session.muted;
    if (session.muted && session.capture) {
      cancelSpeculation(session.capture);
      session.capture.utterance = null;
      if (session.phase === "hearing") session.phase = "listening";
    }
    render();
  }

  function sendNow() {
    const s = session;
    if (!s || s.phase !== "hearing" || !s.capture?.utterance) return;
    const utterance = s.capture.utterance;
    s.capture.utterance = null;
    cancelSpeculation(s.capture);
    s.mark = { speechEnd: performance.now() };
    void heard(utterance);
  }

  function orbAction() {
    const s = session;
    if (!s) return;
    if (s.muted) { toggleMute(); return; }
    if (s.phase === "hearing") { sendNow(); return; }
    if (["thinking", "speaking", "transcribing"].includes(s.phase)) interrupt();
  }

  function activeVoiceLabel() {
    const nat = naturalChoice();
    if (nat) {
      const info = natural?.voices?.find((v) => v.id === nat);
      return info ? `${info.label} · Natural` : "Natural voice";
    }
    const sys = chosenVoice();
    return sys ? sys.name : "";
  }

  /* ---------- UI ---------- */
  const PHASES = {
    starting: "Starting the microphone…", listening: "Listening. Ask anything.", hearing: "Listening…",
    transcribing: "Got it…", thinking: "Thinking…", speaking: "Pipkin is speaking",
  };

  function render() {
    const s = session;
    if (!s) return;
    const overlay = byId("voice-overlay");
    overlay.dataset.phase = s.muted ? "muted" : s.phase;
    // The mic stays open while Pipkin talks only when the user can interrupt by speaking.
    const micOpen = !s.muted && (settings().bargeIn || ["starting", "listening", "hearing"].includes(s.phase));
    for (const track of s.capture?.stream.getAudioTracks() || []) track.enabled = micOpen;
    syncDetector(s);
    byId("voice-notice").textContent = s.notice || "";
    byId("voice-notice").hidden = !s.notice;
    const phaseText = s.muted ? "Microphone paused" : PHASES[s.phase] || "";
    byId("voice-phase").textContent = phaseText;
    byId("voice-phase").hidden = !phaseText;
    const actionBtn = byId("voice-action");
    if (actionBtn) {
      const actionLabel = s.muted ? "Resume mic"
        : s.phase === "hearing" ? "Send now"
        : ["thinking", "speaking", "transcribing"].includes(s.phase) ? "Interrupt" : "";
      actionBtn.textContent = actionLabel;
      actionBtn.hidden = !actionLabel;
    }
    const voicePill = byId("voice-active-pill");
    if (voicePill) {
      const label = activeVoiceLabel();
      voicePill.textContent = label;
      voicePill.hidden = !label;
    }
    byId("voice-you").textContent = s.you;
    byId("voice-you").hidden = !s.you;
    const mute = byId("voice-mute");
    mute.setAttribute("aria-pressed", String(s.muted));
    mute.title = s.muted ? "Resume listening" : "Pause the microphone";
    mute.setAttribute("aria-label", mute.title);
    const speakerOn = settings().speaker;
    const speakerButton = byId("voice-speaker-toggle");
    speakerButton.setAttribute("aria-pressed", String(speakerOn));
    speakerButton.title = speakerOn ? "Turn Pipkin's voice off (captions only)" : "Turn Pipkin's voice on";
    speakerButton.setAttribute("aria-label", speakerButton.title);
    byId("voice-orb").setAttribute("aria-label", s.muted ? "Resume microphone" : s.phase === "hearing" ? "Send now"
      : ["thinking", "speaking", "transcribing"].includes(s.phase) ? "Interrupt" : "Conversation status");
    byId("voice-no-voice").hidden = Boolean(chosenVoice() || naturalChoice());
    renderCaption();
  }

  /* Pipkin's reply as a caption: the part already spoken is bright, the rest is dim. */
  function renderCaption() {
    const s = session;
    if (!s) return;
    const box = byId("voice-pipkin");
    box.hidden = !s.pipkin;
    let cut = Math.min(s.saidUpTo, s.pipkin.length);
    // Brighten whole words only: the estimate is per character, so snap back to the start of a half-said word.
    if (cut < s.pipkin.length && /\S/.test(s.pipkin[cut] || "") && /\S/.test(s.pipkin[cut - 1] || "")) {
      const space = s.pipkin.lastIndexOf(" ", cut);
      cut = space >= 0 ? space + 1 : 0;
    }
    // Show only the last ~240 characters so the stage stays calm on long replies.
    const from = Math.max(0, cut - 160);
    byId("voice-said").textContent = (from > 0 ? "… " : "") + s.pipkin.slice(from, cut);
    byId("voice-upcoming").textContent = s.pipkin.slice(cut, cut + 240);
  }

  function renderTimer() {
    const s = session;
    if (!s) return;
    const seconds = Math.floor((performance.now() - s.startedAt) / 1000);
    byId("voice-timer").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  /* ---------- The orb: a liquid-glass blob that breathes, follows your voice, and pulses with Pipkin's words ----------
     Everything is drawn inside a circle that fades out before the canvas edge, so no square ever shows. Each phase
     only sets targets; the drawn values ease toward them every frame, so phase changes morph instead of snapping. */
  let frame = 0;
  let timerInterval = 0;
  let resizeObserver = null;
  const ORB_TARGETS = {
    starting: { size: 0.92, wobble: 0.5, glow: 0.35, ripple: 0, arcs: 0.6, grey: 0, swirl: 0.4 },
    listening: { size: 1, wobble: 0.7, glow: 0.45, ripple: 0, arcs: 0, grey: 0, swirl: 0.5 },
    hearing: { size: 1.06, wobble: 1, glow: 0.7, ripple: 0.8, arcs: 0, grey: 0, swirl: 0.8 },
    transcribing: { size: 0.96, wobble: 0.55, glow: 0.5, ripple: 0, arcs: 1, grey: 0, swirl: 1.2 },
    thinking: { size: 0.96, wobble: 0.55, glow: 0.5, ripple: 0, arcs: 1, grey: 0, swirl: 1.2 },
    speaking: { size: 1.04, wobble: 0.9, glow: 0.75, ripple: 1, arcs: 0, grey: 0, swirl: 0.9 },
    muted: { size: 0.86, wobble: 0.2, glow: 0.12, ripple: 0, arcs: 0, grey: 1, swirl: 0.2 },
  };

  function startVisuals() {
    stopVisuals();
    timerInterval = setInterval(renderTimer, 500);
    renderTimer();
    const canvas = byId("voice-canvas");
    const ctx = canvas.getContext("2d");
    const fit = () => {
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const size = Math.max(120, Math.round((canvas.clientWidth || 210) * ratio));
      if (canvas.width !== size) { canvas.width = size; canvas.height = size; }
    };
    fit();
    resizeObserver = new ResizeObserver(fit);
    resizeObserver.observe(canvas);
    const style = getComputedStyle(document.documentElement);
    const accent = rgbOf(style.getPropertyValue("--accent"), [18, 138, 95]);
    const accent2 = rgbOf(style.getPropertyValue("--accent-2"), [60, 201, 189]);
    const grey = [138, 143, 136], greyDark = [93, 98, 91];
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const analyserData = new Float32Array(512);
    const p = { ...ORB_TARGETS.starting, level: 0, ripplePhase: 0, spin: 0 };
    let last = performance.now();
    const draw = (now) => {
      frame = requestAnimationFrame(draw);
      const s = session;
      if (!s || document.hidden) { last = now; return; }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const t = reduced ? 0 : now / 1000;
      const phase = s.muted ? "muted" : s.phase;
      const goal = ORB_TARGETS[phase] || ORB_TARGETS.listening;
      if (s.playing?.source && s.analyser) {
        s.analyser.getFloatTimeDomainData(analyserData);
        let sum = 0;
        for (let i = 0; i < analyserData.length; i += 4) sum += analyserData[i] * analyserData[i];
        s.energy = Math.max(s.energy, Math.min(1, Math.sqrt(sum / (analyserData.length / 4)) * 5));
      }
      s.energy *= Math.pow(0.88, dt * 60);
      let level = 0;
      if (phase === "listening") level = Math.min(0.4, Math.sqrt(s.micLevel) * 2.2);
      else if (phase === "hearing") level = Math.min(1, 0.2 + Math.sqrt(s.micLevel) * 3.4);
      else if (phase === "speaking") level = 0.2 + s.energy * 0.7;
      else if (phase === "thinking" || phase === "transcribing") level = 0.12 + 0.08 * Math.sin(t * 2.6);
      // Frame-rate independent easing: shape params glide (~250 ms), the audio level reacts faster (~90 ms).
      const ease = 1 - Math.exp(-dt * 9), quick = 1 - Math.exp(-dt * 22);
      for (const key in goal) p[key] += (goal[key] - p[key]) * ease;
      p.level += (level - p.level) * quick;
      p.ripplePhase = (p.ripplePhase + dt * (0.55 + p.level * 0.5)) % 1;
      p.spin += dt * p.swirl;

      const w = canvas.width, c = w / 2, R = w / 2;
      const main = mixRgb(accent, greyDark, p.grey), light = mixRgb(accent2, grey, p.grey);
      ctx.clearRect(0, 0, w, w);
      // A short squash-and-recover when the user talks over Pipkin.
      const sinceRecoil = s.recoil ? (now - s.recoil) / 1000 : 9;
      const recoil = sinceRecoil < 0.6 && !reduced ? -0.09 * Math.exp(-sinceRecoil * 7) * Math.cos(sinceRecoil * 18) : 0;
      const base = R * 0.45 * p.size * (1 + p.level * 0.16 + recoil);  // R is 1.5× the button radius

      // Ambient glow: fully transparent well before the canvas edge.
      const glow = ctx.createRadialGradient(c, c, base * 0.7, c, c, R * 0.97);
      glow.addColorStop(0, rgba(main, (0.22 + p.level * 0.22) * p.glow * 1.4));
      glow.addColorStop(0.55, rgba(main, (0.08 + p.level * 0.08) * p.glow));
      glow.addColorStop(1, rgba(main, 0));
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(c, c, R * 0.97, 0, Math.PI * 2);
      ctx.fill();

      // Soft ripples (hearing / speaking): filled bands that fade to nothing before they reach the edge.
      if (p.ripple > 0.01 && !reduced) {
        for (let ring = 0; ring < 2; ring += 1) {
          const k = (p.ripplePhase + ring * 0.5) % 1;
          const radius = base * 1.04 + (R * 0.9 - base * 1.04) * k;
          const alpha = p.ripple * (1 - k) * (1 - k) * (0.2 + p.level * 0.25);
          const band = ctx.createRadialGradient(c, c, Math.max(0, radius - w * 0.02), c, c, radius + w * 0.02);
          band.addColorStop(0, rgba(light, 0));
          band.addColorStop(0.5, rgba(light, alpha));
          band.addColorStop(1, rgba(light, 0));
          ctx.fillStyle = band;
          ctx.beginPath();
          ctx.arc(c, c, Math.min(R * 0.96, radius + w * 0.02), 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // The blob: a smooth closed curve through gently moving radii.
      const points = 72;
      const amp = p.wobble * (0.026 + p.level * 0.036);
      const xy = [];
      for (let i = 0; i < points; i += 1) {
        const a = (i / points) * Math.PI * 2;
        const wob = Math.sin(a * 3 + t * 1.3) * 0.55 + Math.sin(a * 2 - t * 0.9 + 1.7) * 0.3 + Math.sin(a * 5 + t * 2.1) * 0.15 * (0.4 + p.level);
        const r = base * (1 + wob * amp);
        xy.push([c + Math.cos(a) * r, c + Math.sin(a) * r]);
      }
      ctx.beginPath();
      for (let i = 0; i <= points; i += 1) {
        const [x0, y0] = xy[i % points], [x1, y1] = xy[(i + 1) % points];
        const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
        if (i === 0) ctx.moveTo(mx, my); else ctx.quadraticCurveTo(x0, y0, mx, my);
      }
      ctx.closePath();
      const body = ctx.createRadialGradient(c - base * 0.35, c - base * 0.4, base * 0.1, c, c, base * 1.15);
      body.addColorStop(0, rgba(mixRgb(light, [255, 255, 255], 0.35), 1));
      body.addColorStop(0.55, rgba(light, 1));
      body.addColorStop(1, rgba(main, 1));
      ctx.fillStyle = body;
      ctx.fill();
      ctx.save();
      ctx.clip();
      // Slowly swirling inner colour, like liquid under glass.
      for (let blob = 0; blob < 2; blob += 1) {
        const ang = p.spin * (blob ? -1.3 : 1) + blob * 2.4;
        const bx = c + Math.cos(ang) * base * 0.42, by = c + Math.sin(ang) * base * 0.42;
        const swirl = ctx.createRadialGradient(bx, by, 0, bx, by, base * 0.85);
        swirl.addColorStop(0, rgba(blob ? main : mixRgb(light, [255, 255, 255], 0.2), 0.55));
        swirl.addColorStop(1, rgba(blob ? main : light, 0));
        ctx.fillStyle = swirl;
        ctx.fillRect(c - base * 1.3, c - base * 1.3, base * 2.6, base * 2.6);
      }
      // Specular highlight and a soft lower rim.
      const hx = c - base * 0.32 + Math.cos(t * 0.6) * base * 0.08, hy = c - base * 0.42 + Math.sin(t * 0.8) * base * 0.06;
      const shine = ctx.createRadialGradient(hx, hy, 0, hx, hy, base * 0.62);
      shine.addColorStop(0, "rgba(255,255,255,0.55)");
      shine.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = shine;
      ctx.fillRect(c - base * 1.3, c - base * 1.3, base * 2.6, base * 2.6);
      const rim = ctx.createRadialGradient(c, c + base * 0.25, base * 0.6, c, c + base * 0.25, base * 1.1);
      rim.addColorStop(0, "rgba(255,255,255,0)");
      rim.addColorStop(1, "rgba(255,255,255,0.18)");
      ctx.fillStyle = rim;
      ctx.fillRect(c - base * 1.3, c - base * 1.3, base * 2.6, base * 2.6);
      ctx.restore();

      // Thinking / transcribing: two soft orbiting arcs that fade in and out with the phase.
      if (p.arcs > 0.01) {
        ctx.lineCap = "round";
        const arc = (radius, from, len, rgb, alpha, width) => {
          ctx.beginPath();
          ctx.arc(c, c, Math.min(R * 0.9, radius), from, from + len);
          ctx.strokeStyle = rgba(rgb, alpha * p.arcs);
          ctx.lineWidth = width;
          ctx.stroke();
        };
        const spin = reduced ? 0 : now / 1000;
        arc(base * 1.24, spin * 2.2, Math.PI * (0.45 + 0.2 * Math.sin(spin * 1.7)), light, 0.85, w * 0.011);
        arc(base * 1.36, -spin * 1.5 + 1, Math.PI * 0.35, main, 0.5, w * 0.008);
      }
    };
    frame = requestAnimationFrame(draw);
  }

  function stopVisuals() {
    cancelAnimationFrame(frame);
    clearInterval(timerInterval);
    resizeObserver?.disconnect();
    resizeObserver = null;
    frame = timerInterval = 0;
  }

  function rgbOf(value, fallback) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(value || "").trim());
    if (!m) return fallback;
    const n = parseInt(m[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
  }
  const mixRgb = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);
  const rgba = (rgb, alpha) => `rgba(${rgb.map((v) => Math.round(v)).join(",")},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;

  function renderSettings() {
    const box = byId("voice-conversation");
    if (!box || !deps) return;
    const current = settings();
    box.checked = current.enabled;
    byId("voice-chat").hidden = !current.enabled;
    const convBody = byId("voice-conversation-body");
    if (convBody) convBody.hidden = !current.enabled;
    const row = byId("voice-speaker-row");
    row.hidden = !current.enabled;
    byId("voice-natural-row").hidden = !current.enabled;
    byId("voice-barge-row").hidden = !current.enabled;
    byId("voice-barge").checked = current.bargeIn;
    renderNaturalCard();
    const select = byId("voice-speaker");
    const voices = localVoices();
    const chosen = chosenVoice();
    const sorted = [...voices].sort((a, b) => quality(b) - quality(a) || a.name.localeCompare(b.name)).filter((v) => quality(v) >= 0);
    const groups = [];
    if (natural?.engine && natural.installed) {
      groups.push(el("optgroup", { label: "Natural voices" },
        ...natural.voices.map((v) => el("option", { value: "kokoro:" + v.id, text: `${v.label} · ${v.detail}` }))));
    }
    groups.push(el("optgroup", { label: "System voices" },
      ...sorted.map((voice) => el("option", { value: voice.voiceURI, text: voiceLabel(voice) }))));
    select.replaceChildren(...groups);
    const naturalPick = naturalChoice();
    select.value = naturalPick ? "kokoro:" + naturalPick : chosen ? chosen.voiceURI : "";
    select.disabled = !voices.length && !naturalPick;
    const highQuality = Boolean(naturalPick) || voices.some((v) => quality(v) >= 2);
    byId("voice-speaker-note").textContent = naturalPick ? "Natural voices run on this computer with Kokoro. Pick a system voice to use that instead."
      : !voices.length ? "No on-device voices found. Pipkin will show replies as text."
      : highQuality ? "Only voices that run on this computer are offered. High-quality voices are listed first."
      : deps.isMac ? "For a far more natural voice, download a Premium voice (for example Ava or Zoe): System Settings › Accessibility › Spoken Content › System voice › Manage Voices. Then reopen this page."
      : "For a more natural voice, add a natural voice in Windows Settings › Time & language › Speech. Then reopen this page.";
    byId("voice-rate").value = String(current.rate);
    byId("voice-volume").value = String(Math.round(current.volume * 100));
  }

  function renderNaturalCard() {
    const actions = byId("voice-natural-actions");
    const note = byId("voice-natural-note");
    if (!actions) return;
    const mb = natural ? Math.round(natural.size / 1e6) : 132;
    actions.replaceChildren();
    if (!natural) {
      note.textContent = "Checking the natural voice…";
      return;
    }
    if (!natural.engine) {
      note.textContent = "This build of Pipkin doesn't include the natural voice engine.";
      return;
    }
    const job = natural.download;
    if (job?.state === "downloading") {
      const percent = Math.floor((job.received / job.size) * 100);
      note.textContent = "Downloading the natural voice… You can keep using Pipkin.";
      actions.append(el("span", { className: "voice-progress", text: `${percent}%` },
        el("span", { className: "voice-progress-bar", style: `--progress:${percent}%` })),
      el("button", { type: "button", className: "button small", text: "Cancel",
        onclick: async () => {
          try { natural = await (await naturalPost("cancel")).json(); renderSettings(); }
          catch (error) { deps.announce(error.message, true); }
        } }));
    } else if (natural.installed) {
      const diskNote = natural.diskBytes ? ` (${Math.round(natural.diskBytes / 1e6)} MB on disk)` : "";
      note.classList.remove("voice-error");
      note.textContent = `Installed${diskNote}. Eight natural English voices that run on this computer. Pick one below.`;
      actions.append(el("span", { className: "task-status-pill", dataset: { status: "active" }, text: "Installed" }),
        el("button", { type: "button", className: "button small", text: "Remove", onclick: async () => {
          if (session || opening || previewing) { deps.announce("End the conversation or preview before removing a voice.", true); return; }
          try { natural = await (await naturalPost("remove")).json(); renderSettings(); }
          catch (error) { deps.announce(error.message, true); }
        } }));
    } else {
      const failed = job?.state === "failed";
      note.classList.toggle("voice-error", Boolean(failed));
      note.textContent = failed ? job.error
        : `Human-sounding voices made on this computer (Kokoro). A one-time ${mb} MB download; speech synthesis runs locally.`;
      actions.append(el("button", { type: "button", className: "button small accent", text: `${failed ? "Retry" : "Download"} · ${mb} MB`, onclick: async () => {
        try {
          natural = await (await naturalPost("download")).json();
        } catch (error) {
          deps.announce(error.message, true);
        }
        void refreshNatural();
      } }));
    }
  }

  function init(options) {
    deps = options;
    byId("voice-chat").addEventListener("click", () => ((session || opening) ? close() : void open()));
    byId("voice-end").addEventListener("click", close);
    byId("voice-mute").addEventListener("click", toggleMute);
    byId("voice-speaker-toggle").addEventListener("click", () => {
      const on = !settings().speaker;
      deps.saveSettings({ voiceSpeaker: on });
      if (!on && session) {
        stopNatural(session);
        if ("speechSynthesis" in window) speechSynthesis.cancel();
        session.queue = 0;
        session.saidUpTo = session.pipkin.length;
        maybeListen(session.gen);
      }
      render();
    });
    byId("voice-speed").addEventListener("change", (event) => {
      deps.saveSettings({ voiceRate: Number(event.target.value) });
      byId("voice-rate").value = event.target.value;
    });
    byId("voice-settings").addEventListener("click", () => deps.openSettings("tab-voice"));
    byId("voice-active-pill")?.addEventListener("click", () => deps.openSettings("tab-voice"));
    byId("voice-volume").addEventListener("input", (event) => {
      const vol = Number(event.target.value) / 100;
      deps.saveSettings({ voiceVolume: vol });
      if (session?.gain && session.output) {
        // One live volume: the slider, ducking and each new sentence all read settings().volume.
        session.gain.gain.cancelScheduledValues(session.output.currentTime);
        session.gain.gain.setValueAtTime(vol * (session.ducked ? DUCK_GAIN : 1), session.output.currentTime);
      }
    });
    byId("voice-orb").addEventListener("click", orbAction);
    byId("voice-barge").addEventListener("change", (event) => {
      deps.saveSettings({ voiceBargeIn: event.target.checked });
      if (session) render();
    });
    byId("voice-action")?.addEventListener("click", orbAction);
    byId("voice-conversation").addEventListener("change", (event) => {
      deps.saveSettings({ voiceConversation: event.target.checked });
      if (!event.target.checked) close();
      renderSettings();
    });
    byId("voice-speaker").addEventListener("change", (event) => {
      deps.saveSettings({ voiceName: event.target.value });
      if (event.target.value.startsWith("kokoro:")) {
        void naturalPost("warm", { voice: event.target.value.slice(7) }).catch(() => {});
      }
      renderSettings();
      if (session) render();
    });
    byId("voice-rate").addEventListener("change", (event) => {
      deps.saveSettings({ voiceRate: Number(event.target.value) });
      byId("voice-speed").value = event.target.value;
    });
    let previewCancel = null;
    byId("voice-preview").addEventListener("click", async () => {
      if (previewCancel) { previewCancel(); return; }
      if (session || opening) { deps.announce("End the conversation before previewing a voice.", true); return; }
      if (previewing) return;
      previewing = true;
      const button = byId("voice-preview");
      button.textContent = "Loading…";
      let context;
      let watchdog;
      let source;
      const abort = new AbortController();
      previewCancel = () => {
        abort.abort();
        try { source?.stop(); } catch { /* already stopped */ }
        if ("speechSynthesis" in window) speechSynthesis.cancel();
      };
      try {
        const naturalPick = naturalChoice();
        if (naturalPick) {
          context = new AudioContext();
          if (context.state === "suspended") await context.resume();
          const buffer = await naturalAudio("Hi, I'm Pipkin. This is how I'll sound when we talk.", naturalPick, context, abort.signal);
          if (abort.signal.aborted) return;
          button.textContent = "Stop";
          const gain = context.createGain();
          gain.gain.value = settings().volume;
          source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(gain).connect(context.destination);
          await new Promise((resolve, reject) => {
            source.onended = resolve;
            watchdog = setTimeout(() => reject(new Error("Voice preview timed out.")), Math.max(10000, (buffer.duration + 5) * 1000));
            source.start();
          });
        } else {
          const voice = chosenVoice();
          if (!voice) throw new Error("No on-device voice is available.");
          button.textContent = "Stop";
          const sample = new SpeechSynthesisUtterance("Hi, I'm Pipkin. This is how I'll sound.");
          sample.voice = voice;
          sample.lang = voice.lang;
          sample.rate = settings().rate;
          sample.volume = settings().volume;
          await new Promise((resolve, reject) => {
            sample.onend = resolve;
            sample.onerror = () => (abort.signal.aborted ? resolve() : reject(new Error("Voice preview failed.")));
            watchdog = setTimeout(() => { speechSynthesis.cancel(); reject(new Error("Voice preview timed out.")); }, 15000);
            speechSynthesis.speak(sample);
          });
        }
      } catch (error) {
        if (error?.name !== "AbortError") deps.announce(error.message, true);
      } finally {
        clearTimeout(watchdog);
        previewCancel = null;
        if (context) await context.close().catch(() => {});
        previewing = false;
        button.textContent = "Preview";
      }
    });
    document.addEventListener("keydown", (event) => {
      if (!session || document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        close();
      } else if (event.key === " " && !event.target.closest("input, textarea, select, button")) {
        event.preventDefault();
        orbAction();
      }
    }, true);
    window.addEventListener("pagehide", close);
    if ("speechSynthesis" in window) speechSynthesis.addEventListener("voiceschanged", renderSettings);
    renderSettings();
    void refreshNatural();
  }

  window.PipkinVoice = {
    init,
    renderSettings: () => deps && (renderSettings(), void refreshNatural()),
    toggle: () => deps && settings().enabled && ((session || opening) ? close() : void open()),
    get active() { return Boolean(session || opening); },
    close,
    speakable, speechChunks,
    getMetrics: () => metrics.map((entry) => ({ ...entry })),
  };
})();
