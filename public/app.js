// NightBell dashboard + Live Demo Simulator.
// The simulator speaks Twilio's ConversationRelay WebSocket protocol to /sim.
(() => {
  const $ = (id) => document.getElementById(id);
  let ws = null;
  let inCall = false;
  let callGen = 0;
  let callSid = null;
  let connection = null;
  let scenarioRunning = false;
  let scenarioGen = 0;
  let resetting = null;
  let requestSeq = 0;
  let ending = false;
  let recognition = null;
  // Live calls automatically enable spoken replies and continuous hands-free listening.
  const audioOutput = { checked: true };
  let handsFree = false;
  let micMuted = false;
  let micUnavailable = "";
  let voiceReady = false;
  let micActive = false;
  let listenTimer = null;
  let endpointTimer = null;
  let recognitionRetries = 0;
  let conversationLang = "en-IN";
  let interimVoice = "";
  let currentEpoch = null;
  const pageOpenedAt = Date.now();
  // Fresh per page load unless ?session=<id> explicitly selects a session to monitor.
  // ?session=default shows real Twilio phone calls.
  const requestedSession = (() => {
    try {
      const value = new URLSearchParams(window.location.search).get("session");
      return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
    } catch { return null; }
  })();
  let currentSessionId = requestedSession || (() => {
    try { if (crypto && crypto.randomUUID) return "s-" + crypto.randomUUID().replace(/-/g, ""); } catch {}
    return "s-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  })();
  const sessionId = currentSessionId;
  // v25: the admin token is never read from the URL. Operators keep it in sessionStorage only
  // (e.g. sessionStorage.setItem("nightbell_admin_token", ...)); EventSource gets a single-use stream ticket.
  const adminToken = (() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has("admin_token")) {
        params.delete("admin_token");
        const q = params.toString();
        try { history.replaceState(null, "", window.location.pathname + (q ? "?" + q : "") + window.location.hash); } catch {}
      }
      return sessionStorage.getItem("nightbell_admin_token") || "";
    } catch { return ""; }
  })();
  let sessionQuery = "?session=" + encodeURIComponent(sessionId);
  let headerlessQuery = sessionQuery;
  let operatorProtected = false;
  async function mintStreamTicket() {
    if (!adminToken || !nativeFetch) return "";
    try {
      const r = await nativeFetch("/api/admin/stream-token", { method: "POST", headers: { authorization: "Bearer " + adminToken }, cache: "no-store" });
      if (!r.ok) return "";
      const data = await r.json();
      return typeof data.token === "string" ? data.token : "";
    } catch { return ""; }
  }
  const nativeFetch = typeof window !== "undefined" && window.fetch ? window.fetch.bind(window) : null;
  if (nativeFetch) window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (adminToken && document.body.dataset.session === "default" && typeof url === "string" && url.startsWith("/api/")) {
      const headers = new Headers((init && init.headers) || (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
      if (!headers.has("authorization") && !headers.has("x-admin-token")) headers.set("authorization", "Bearer " + adminToken);
      init = { ...(init || {}), headers };
    }
    return nativeFetch(input, init);
  };
  document.body.dataset.session = sessionId;
  let endReason = "";
  let latencyShownForCall = null;
  const seenTickets = new Set();
  const seenActions = new Set();
  const seenMessages = new WeakSet();
  let callEnded = false;       // a call finished (goodbye, handoff or hang up) and its transcript is still on screen
  let sessionSeen = false;     // this page has started or observed a call; before that the stage stays idle
  let callStartedShown = null; // callSid whose "Call started" line is already in the transcript
  const earlyEvents = [];      // simulator events that arrived before "Call started" was rendered

  const transcript = $("transcript");
  const actions = $("actions");
  const pending = new Map();       // request id -> { sentAt, measured, resolve }
  let lastAgentReplyAt = 0;        // v17: time the latest agent reply was rendered in the transcript
  const renderedMessages = new Set();
  const spokenMessages = new Set();
  const seenEvents = new Set();
  const retiredCalls = new Set();
  const actionMap = new Map();
  const timers = new Set();

  function delay(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { timers.delete(t); resolve(); }, ms);
      timers.add(t);
    });
  }

  function remember(set, value) {
    set.add(value);
    if (set.size > 1000) set.delete(set.values().next().value);
  }

  function setCallUi(active) {
    inCall = active;
    const connecting = !active && !!ws && ws.readyState === WebSocket.CONNECTING;
    $("start").disabled = active || connecting;
    $("hangup").disabled = !(active || connecting);
    $("interrupt").disabled = true; // updateAgentStatus enables it only while the agent is thinking or speaking
    $("utterance").disabled = !active;
    $("sendBtn").disabled = !active;
    document.querySelectorAll("[data-digit]").forEach((b) => (b.disabled = !active));
    $("scenario").disabled = scenarioRunning;
    updateAgentStatus();
    syncStage();
  }

  // ---- Stage + calm rail: one focal point per state (idle / live / emergency)
  function syncStage() {
    const banner = $("emergencyBanner");
    const hasConversation = !!transcript.querySelector(".msg, .sys");
    const connecting = !!ws && ws.readyState === WebSocket.CONNECTING;
    const active = inCall || connecting || scenarioRunning;
    // A fresh page load never shows a stale LIVE emergency left over on the server from an earlier session.
    if (banner && !sessionSeen && !active && !banner.hidden) banner.hidden = true;
    // v13: a visible banner is only a life-safety emergency when its kind is "emergency".
    // A routine/urgent ticket escalated to the Night Supervisor for a missed ACK is "supervisor follow-up".
    const bannerShown = !!banner && !banner.hidden;
    const supervisorFollowUp = bannerShown && banner.dataset.kind === "unacknowledged";
    const emergency = bannerShown && !supervisorFollowUp;
    const ended = !active && callEnded && hasConversation;
    let stage = "idle";
    if (ended) stage = "ended";
    else if (emergency && (active || sessionSeen)) stage = "emergency";
    else if (active || (hasConversation && sessionSeen)) stage = "live";
    if (banner) {
      banner.classList.toggle("ended", ended || (!active && stage !== "emergency"));
      const title = banner.querySelector("strong");
      if (title) {
        const label = banner.classList.contains("ended")
          ? '<span class="em-pulse" aria-hidden="true"></span>Escalated (call ended)'
          : '<span class="em-pulse" aria-hidden="true"></span>' + (banner.dataset.kind === "unacknowledged"
            ? "UNACKNOWLEDGED TICKET — ESCALATED TO NIGHT SUPERVISOR"
            : "🚨 LIVE EMERGENCY ESCALATION");
        if (title.innerHTML !== label) title.innerHTML = label;
      }
    }
    const endedBar = $("endedBar");
    if (endedBar) endedBar.hidden = !ended;
    if (document.body.dataset.stage !== stage) {
      document.body.dataset.stage = stage;
      // Layout height changes between stages (e.g. the emergency spotlight appears); keep the latest turn in view.
      requestAnimationFrame(() => { transcript.scrollTop = transcript.scrollHeight; });
    }
    if (stage === "idle") {
      if (banner && !sessionSeen) banner.hidden = true;
      const mini = $("whyMini");
      if (mini) mini.hidden = true;
    } else {
      const mini = $("whyMini");
      if (mini) mini.hidden = !["suppressed", "escalated", "clear"].includes(mini.dataset.outcome);
    }
    const call = active ? "active" : "ended";
    document.body.dataset.call = call;
    const label = $("callStateText");
    if (label) label.textContent = call === "active" ? (connecting && !inCall ? "Connecting…" : (emergency ? "Live call · emergency" : supervisorFollowUp ? "Live call · supervisor follow-up" : "Live call")) : (endReason === "handoff" && ended ? "Transferred to night supervisor" : "Call ended");
    const now = $("callerNow");
    const sel = $("caller");
    if (now && sel && sel.selectedOptions[0]) {
      const text = sel.selectedOptions[0].textContent.replace(/\s*\([^)]*\)\s*$/, "");
      now.textContent = text;
      const avatar = $("callerAvatar");
      if (avatar) avatar.textContent = /unknown/i.test(text) ? "?" : text.trim().charAt(0).toUpperCase();
    }
  }

  function selectTab(which) {
    const crewTab = $("tabCrew"), logTab = $("tabLog");
    if (!crewTab || !logTab) return;
    const crew = which === "crew";
    crewTab.setAttribute("aria-selected", String(crew));
    logTab.setAttribute("aria-selected", String(!crew));
    crewTab.tabIndex = crew ? 0 : -1;
    logTab.tabIndex = crew ? -1 : 0;
    $("paneCrew").hidden = !crew;
    $("paneLog").hidden = crew;
  }

  let lastToolCount = 0;
  let flashTimer = null;
  function updateRailCounts(crewSize) {
    const crewCount = $("crewCount"), toolCount = $("toolCount");
    const crewEl = $("crew");
    if (crewCount) crewCount.textContent = String(crewEl ? crewEl.querySelectorAll(".tech").length : (crewSize || 0));
    const n = actions ? actions.querySelectorAll(".action").length : 0;
    if (toolCount) toolCount.textContent = String(n);
    const esc = $("escalations");
    if (esc && !esc.children.length) esc.innerHTML = '<p class="empty">No escalations.</p>';
    if (n > lastToolCount) {
      const logTab = $("tabLog");
      if (logTab) {
        logTab.classList.remove("flash");
        void logTab.offsetWidth;
        logTab.classList.add("flash");
        clearTimeout(flashTimer);
        flashTimer = setTimeout(() => logTab.classList.remove("flash"), 1200);
      }
    }
    lastToolCount = n;
  }

  let transcriptScrollFrame = 0;
  function scrollTranscriptToBottom() {
    if (transcriptScrollFrame) cancelAnimationFrame(transcriptScrollFrame);
    transcriptScrollFrame = requestAnimationFrame(() => {
      transcriptScrollFrame = 0;
      transcript.scrollTop = transcript.scrollHeight;
    });
  }

  function clearEmpty(el) { const e = el.querySelector(".empty"); if (e) e.remove(); }

  function addMsg(role, text, meta, messageId) {
    if (role === "agent" && typeof text === "string") text = text.replace(/([?!])(?=[\p{Lu}])/gu, "$1 ");
    if (messageId && renderedMessages.has(messageId)) {
      // The other channel may carry metadata that the first one lacked.
      return;
    }
    if (messageId) remember(renderedMessages, messageId);
    clearEmpty(transcript);
    const d = document.createElement("div");
    d.className = "msg " + role;
    d.dataset.role = role;
    if (role === "agent") lastAgentReplyAt = performance.now();
    if (messageId) d.dataset.messageId = messageId;
    const label = document.createElement("span");
    label.className = "role";
    label.textContent = role === "agent" ? "agent" : "caller";
    const body = document.createElement("span");
    body.className = "body";
    const chars = Array.from(text);
    if (role === "caller" && chars.length > 280) {
      const preview = document.createElement("span");
      preview.className = "preview";
      preview.textContent = chars.slice(0, 280).join("").trimEnd() + "… ";
      const more = document.createElement("details");
      more.className = "truncated";
      const sum = document.createElement("summary");
      sum.textContent = "show all " + chars.length + " characters";
      const fullText = document.createElement("div");
      fullText.className = "full-text";
      fullText.textContent = text;
      more.append(sum, fullText);
      // Expanded: show the full text once, and hide the 280-character preview so nothing is duplicated.
      more.addEventListener("toggle", () => {
        preview.hidden = more.open;
        sum.textContent = more.open ? "show less" : "show all " + chars.length + " characters";
      });
      body.append(preview, more);
    } else {
      body.textContent = text;
    }
    if (/[\u0900-\u097F]/.test(text)) body.lang = "hi-IN";
    d.append(label, body);
    if (meta) {
      const m = document.createElement("span");
      m.className = "meta";
      m.textContent = meta;
      d.appendChild(m);
    }
    transcript.appendChild(d);
    scrollTranscriptToBottom();
    syncStage();
  }

  function addSys(text) {
    clearEmpty(transcript);
    const d = document.createElement("div");
    d.className = "sys";
    d.textContent = text;
    transcript.appendChild(d);
    scrollTranscriptToBottom();
    syncStage();
  }

  function notice(text) {
    const el = $("notice");
    el.textContent = text || "";
    el.hidden = !text;
  }

  function isStatusOrGoodbyeChip(b) {
    const say = String(b.dataset.say || "");
    return /\b(bye|goodbye|that'?s all)\b/i.test(say) || /\bstatus\b/i.test(say) || /kab\s*tak|aayega/i.test(say);
  }

  /** Goodbye and status-only chips only make sense during a live call; they never start a new call. */
  function syncQuickChips() {
    const live = inCall && !ending && !!ws && ws.readyState === WebSocket.OPEN;
    document.querySelectorAll("[data-say]").forEach((b) => {
      if (!isStatusOrGoodbyeChip(b)) return;
      b.disabled = !live;
      b.setAttribute("aria-disabled", String(!live));
      b.title = live ? "" : "Available during a live call";
    });
  }

  // ---- speech playback: replies are synthesised ahead and played in order
  let ttsGen = 0;
  let audioQueue = Promise.resolve();
  let queuedAudio = 0;
  let audioState = "idle";
  let preparingVoice = false;
  let preparingTimer = null;
  function setPreparingVoice(on) {
    clearTimeout(preparingTimer);
    preparingTimer = null;
    preparingVoice = Boolean(on && audioOutput.checked && !autoplayBlocked);
    if (preparingVoice) {
      preparingTimer = setTimeout(() => {
        preparingVoice = false;
        preparingTimer = null;
        updateAgentStatus();
      }, 8000);
    }
    if (typeof updateAgentStatus === "function") updateAgentStatus();
  }
  let currentUrl = null;
  let finishCurrent = null;
  const ttsControllers = new Set();
  const player = new Audio();
  player.preload = "auto";
  player.hidden = true;
  document.body.appendChild(player);
  let unlocked = false;
  let autoplayBlocked = false;
  const AUDIO_NOTICE = "🔇 Audio paused by browser — click anywhere to enable";
  function showAudioNotice() {
    const el = $("notice");
    el.textContent = AUDIO_NOTICE;
    el.hidden = false;
    el.classList.add("audio-unlock");
    el.style.cursor = "pointer";
  }
  function hideAudioNotice() {
    const el = $("notice");
    if (el.textContent === AUDIO_NOTICE) { el.textContent = ""; el.hidden = true; }
    el.classList.remove("audio-unlock");
    el.style.cursor = "";
  }
  // Any user gesture unlocks audio for the rest of the page session.
  document.addEventListener("pointerdown", () => {
    if (autoplayBlocked) { autoplayBlocked = false; unlocked = false; hideAudioNotice(); }
    unlockAudio();
  }, true);
  document.addEventListener("keydown", () => {
    if (autoplayBlocked) { autoplayBlocked = false; unlocked = false; hideAudioNotice(); }
  }, true);

  const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm9yd2ViYXRmYiAgAAAAAAEAAQAcAAAAGAAAAAEACAAZZgAAAGRhdGAAAAA=";
  function unlockAudio() {
    if (unlocked || queuedAudio > 0) return;
    unlocked = true;
    try {
      player.src = SILENT_WAV;
      const p = player.play();
      if (p && p.then) p.then(() => {
        if (player.src === SILENT_WAV) player.pause();
      }).catch(() => { unlocked = false; });
    } catch { unlocked = false; }
  }

  function langOf(text) { return /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN"; }
  function setVoiceNow(text) { const el = $("voiceNow"); if (el) el.textContent = "voice: " + text; }
  let voiceIdleLabel = "";
  function resetVoiceNow() {
    const sel = $("voiceSel");
    const opt = sel && sel.selectedOptions && sel.selectedOptions[0];
    const label = opt ? opt.textContent : "Auto";
    setVoiceNow(voiceIdleLabel ? label + " · " + voiceIdleLabel : label);
  }

  function speechText(text) {
    const digits = ["zero","one","two","three","four","five","six","seven","eight","nine"];
    return text
      .replace(/(?:\bticket\s+|टिकट\s*)?\bNB-(\d+)\b/gi, (_m, n) =>
        (langOf(text) === "hi-IN" ? "टिकट " : "ticket ") + "N B, " + n.split("").map(d => digits[Number(d)]).join(" "))
      .replace(/\b(Thanks|Thank you|Hello|Hi|Namaste),\s+(?=Priya|Rahul|Sunita|Joseph|Ananya|Manjunath|Imran|Ravi|Suresh|Kiran)/gi,
        (_m, w) => (w.toLowerCase() === "thanks" ? "Thank you" : w) + " ");
  }

  function splitSpeech(text) {
    const out = [];
    let rest = text.trim();
    while (rest.length > 650) {
      let cut = -1;
      const part = rest.slice(0, 650);
      const matches = [...part.matchAll(/[.!?।]\s/g)];
      if (matches.length) cut = matches[matches.length - 1].index + 1;
      if (cut < 100) cut = part.lastIndexOf(" ");
      if (cut < 100) cut = 650;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  }

  function pickBrowserVoice(lang) {
    if (!("speechSynthesis" in window)) return null;
    const voices = speechSynthesis.getVoices() || [];
    const norm = (v) => (v.lang || "").replace("_", "-").toLowerCase();
    return voices.find((v) => norm(v) === lang.toLowerCase())
      || voices.find((v) => lang === "hi-IN" ? /^hi/.test(norm(v)) : /en-in/.test(norm(v)))
      || null;
  }

  function updateAgentStatus() {
    const el = $("speaking");
    // Ensure mic availability is evaluated before deriving the header status so both stay mutually exclusive.
    const live = inCall && !ending;
    const demo = live && (scenarioRunning || !handsFree);
    if (live && !demo && !micUnavailable) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) micUnavailable = "Speech recognition isn't supported in this browser.";
      else if (!window.isSecureContext) micUnavailable = "Microphone access requires a secure connection.";
    }
    let state = "idle", text = "";
    if (audioState === "speaking" && (inCall || ending)) { state = "speaking"; text = "🔊 Agent speaking…"; }
    else if (!inCall && callEnded) { state = "ended"; text = ""; }
    else if (pending.size > 0) { state = "thinking"; text = "Agent thinking…"; }
    else if (preparingVoice && queuedAudio > 0 && audioOutput.checked && !autoplayBlocked) { state = "thinking"; text = "Agent preparing voice…"; }
    else if (live && demo) { state = "mic-off"; text = "Mic off — scripted demo"; }
    else if (live && micUnavailable) { state = "mic-off"; text = "Mic off — type or retry"; }
    else if (live && micMuted) { state = "muted"; text = "Mic muted — type or unmute"; }
    else if (live && micActive) { state = "listening"; text = "Listening — go ahead"; }
    else if (live) { state = "ready"; text = "Ready — type or speak"; }
    el.dataset.state = state;
    el.textContent = text;
    el.hidden = !text;
    document.body.dataset.agentState = state;
    // Interrupt is only meaningful while the agent is thinking or speaking, never while merely listening.
    const interruptBtn = $("interrupt");
    if (interruptBtn) interruptBtn.disabled = !(inCall && !ending && (state === "speaking" || state === "thinking"));
    syncQuickChips();
    syncHandsFree();
  }

  function browserSpeak(text, gen) {
    if (!("speechSynthesis" in window) || !audioOutput.checked) {
      if (gen === ttsGen) setPreparingVoice(false);
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        if (finishCurrent === done) finishCurrent = null;
        if (gen === ttsGen) { audioState = "idle"; setPreparingVoice(false); }
        resolve();
      };
      finishCurrent = done;
      if (gen !== ttsGen) return done();
      try {
        const u = new SpeechSynthesisUtterance(speechText(text));
        const lang = langOf(text);
        u.lang = lang;
        const v = pickBrowserVoice(lang);
        if (v) u.voice = v;
        u.rate = 1;
        u.onstart = () => { if (gen === ttsGen) { audioState = "speaking"; setPreparingVoice(false); } };
        u.onend = done;
        u.onerror = done;
        u.onpause = done;
        setVoiceNow("browser " + (v ? v.name : lang) + " (fallback)");
        const originalStart = u.onstart;
        u.onstart = (ev) => { clearTimeout(timer); timer = setTimeout(done, Math.min(30000, 4000 + text.length * 110)); originalStart(ev); };
        timer = setTimeout(done, 2500);
        speechSynthesis.speak(u);
      } catch { done(); }
    });
  }

  function playBlob(blob, gen) {
    return new Promise((resolve, reject) => {
      if (gen !== ttsGen || !audioOutput.checked) return resolve();
      let timer, startTimer;
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer); clearTimeout(startTimer);
        if (finishCurrent === done) finishCurrent = null;
        player.onended = null; player.onerror = null; player.onplaying = null;
      };
      const done = () => {
        if (settled) return;
        cleanup();
        if (gen === ttsGen) { audioState = "idle"; setPreparingVoice(false); }
        resolve();
      };
      const fail = (err) => {
        if (settled) return;
        cleanup();
        if (gen !== ttsGen) return resolve();
        audioState = "idle";
        setPreparingVoice(false);
        if (err && (err.name === "NotAllowedError" || err.name === "AbortError" && autoplayBlocked)) {
          autoplayBlocked = true;
          showAudioNotice();
          audioState = "idle";
          updateAgentStatus();
          return resolve(); // never hang the queue waiting for a blocked autoplay
        }
        reject(err || new Error("audio playback failed"));
      };
      finishCurrent = done;
      try {
        if (currentUrl) URL.revokeObjectURL(currentUrl);
        currentUrl = URL.createObjectURL(blob);
        player.onended = done;
        player.onerror = () => fail(new Error("audio playback failed"));
        player.onplaying = () => {
          if (settled || gen !== ttsGen) return;
          if (audioState === "speaking" && !preparingVoice && timer) return;
          clearTimeout(startTimer);
          clearTimeout(timer);
          audioState = "speaking";
          setPreparingVoice(false);
          const duration = Number.isFinite(player.duration) && player.duration > 0 ? player.duration * 1000 : 20000;
          timer = setTimeout(done, duration + 1500);
        };
        startTimer = setTimeout(() => fail(new Error("audio did not start")), autoplayBlocked ? 300 : 3000);
        player.src = currentUrl;
        const p = player.play();
        if (p && p.then) {
          p.then(() => {
            if (!settled && gen === ttsGen && !player.paused && !player.ended && player.onplaying) player.onplaying();
          }, fail);
        } else if (p && p.catch) p.catch(fail);
      } catch (e) { fail(e); }
    });
  }

  function fetchAudio(text, gen) {
    const sel = $("voiceSel");
    const voice = sel && sel.value ? sel.value : "auto";
    const ctrl = new AbortController();
    ttsControllers.add(ctrl);
    const timer = setTimeout(() => ctrl.abort(), 7000);
    return (async () => {
      try {
        const r = await fetch("/api/tts" + sessionQuery, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: speechText(text), lang: langOf(text), voice }),
          signal: ctrl.signal,
        });
        if (!r.ok) throw new Error("tts http " + r.status);
        const blob = await r.blob();
        if (gen !== ttsGen) return null;
        return { blob, provider: r.headers.get("x-tts-provider") || "", voice: r.headers.get("x-tts-voice") || "" };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        ttsControllers.delete(ctrl);
      }
    })();
  }

  function speak(text) {
    pauseRecognition();
    if (!audioOutput.checked || !text.trim()) {
      if (!audioOutput.checked) stopSpeaking();
      else updateAgentStatus();
      return audioQueue;
    }
    if (autoplayBlocked) { showAudioNotice(); setPreparingVoice(false); return audioQueue; }
    const gen = ttsGen;
    for (const part of splitSpeech(text)) {
      const prepared = fetchAudio(part, gen);
      queuedAudio++;
      if (audioState !== "speaking") setPreparingVoice(true);
      audioQueue = audioQueue.catch(() => {}).then(async () => {
        try {
          const audio = await prepared;
          if (gen !== ttsGen || !audioOutput.checked || autoplayBlocked) return;
          if (audio) {
            try {
              setVoiceNow([audio.provider, audio.voice].filter(Boolean).join(" · "));
              await playBlob(audio.blob, gen);
            } catch {
              if (gen === ttsGen) {
                audioState = "idle";
                setPreparingVoice(false);
                if (audioOutput.checked && !autoplayBlocked) await browserSpeak(part, gen);
              }
            }
          } else {
            setPreparingVoice(false);
            await browserSpeak(part, gen);
          }
        } finally {
          if (gen === ttsGen) {
            queuedAudio = Math.max(0, queuedAudio - 1);
            audioState = "idle";
            setPreparingVoice(queuedAudio > 0 && audioOutput.checked && !autoplayBlocked);
            updateAgentStatus();
          }
        }
      });
    }
    updateAgentStatus();
    return audioQueue;
  }

  // Immediately stop any playing agent audio and cancel in-flight TTS requests.
  function stopSpeaking() {
    ttsGen++; // monotonic generation: every queued or in-flight clip from before is now stale
    for (const c of ttsControllers) { try { c.abort(); } catch {} }
    ttsControllers.clear();
    // Resolve the active promise before clearing the media element.
    if (finishCurrent) { const f = finishCurrent; finishCurrent = null; try { f(); } catch {} }
    try {
      player.pause();
      player.onended = null; player.onerror = null; player.onplaying = null;
      player.removeAttribute("src");
      player.src = "";
      player.load();
    } catch {}
    if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
    if ("speechSynthesis" in window) { try { speechSynthesis.cancel(); } catch {} }
    queuedAudio = 0;
    audioQueue = Promise.resolve();
    audioState = "idle";
    setPreparingVoice(false);
    updateAgentStatus();
  }

  async function loadVoices() {
    const sel = $("voiceSel");
    if (!sel) return;
    try {
      const info = await (await fetch("/api/tts/voices")).json();
      sel.innerHTML = "";
      for (const v of info.voices || []) {
        const o = document.createElement("option");
        o.value = v.id; o.textContent = v.label;
        sel.appendChild(o);
      }
      if (info.defaultVoice && [...sel.options].some((o) => o.value === info.defaultVoice)) sel.value = info.defaultVoice;
      const chain = (info.chain || []).join(" → ");
      voiceIdleLabel = chain || "browser";
      resetVoiceNow();
      sel.onchange = () => { stopSpeaking(); resetVoiceNow(); };
    } catch { setVoiceNow("browser"); }
  }

  function makePending(id) {
    let entry;
    const promise = new Promise((resolve) => {
      entry = { id, sentAt: performance.now(), measured: false, received: false, resolve: null, timer: null };
      entry.resolve = () => {
        clearTimeout(entry.timer);
        if (pending.get(id) === entry) pending.delete(id);
        resolve();
        updateAgentStatus();
      };
    });
    entry.timer = setTimeout(() => {
      if (!pending.has(id)) return;
      // v17: never show a timeout notice when the agent's reply for this turn is already on screen
      // (for example an emergency guardrail reply whose pending entry was not cleared).
      if (!entry.received && !(lastAgentReplyAt >= entry.sentAt)) {
        notice("The agent didn't respond in time. Please send your message again.");
      }
      entry.resolve();
    }, 25000);
    pending.set(id, entry);
    updateAgentStatus();
    return promise;
  }

  function clearPending() {
    const entries = [...pending.values()];
    pending.clear();
    for (const e of entries) { clearTimeout(e.timer); e.resolve(); }
  }

  function fmtMs(ms) {
    const n = Math.max(0, Math.round(Number(ms) || 0));
    return n < 10 ? "< 10 ms" : n + " ms";
  }

  function metadata(engine, ms, language) {
    return [
      "engine: " + (engine || "rules"),
      fmtMs(ms),
      language === "hi-IN" ? "हिन्दी" : "",
    ].filter(Boolean).join(" · ");
  }

  function showLatency(ms) {
    $("latency").textContent = "first response: " + fmtMs(ms);
    latencyShownForCall = callSid;
  }

  /** Guarantee the pill is populated once the first agent reply of a call is on screen. */
  function ensureLatencyShown(totalMs) {
    const el = $("latency");
    if (!el || latencyShownForCall === callSid) return;
    const n = Number(totalMs);
    showLatency(Number.isFinite(n) ? n : 0);
  }

  function measure(requestId) {
    const entry = requestId ? pending.get(requestId) : pending.values().next().value;
    if (entry && !entry.measured) {
      entry.measured = true;
      showLatency(performance.now() - entry.sentAt);
    }
    return entry;
  }

  // ---- simulator socket
  async function startCall() {
    if (resetting) await resetting;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) && !ending) {
      return connection || Promise.resolve(inCall);
    }
    if (ws) hangup();
    const freshAfterEnd = callEnded || Boolean(transcript.querySelector(".sys.ended-line"));
    if (freshAfterEnd && !scenarioRunning) beginFreshCallSession();
    else if (freshAfterEnd && scenarioRunning && transcript.querySelector(".msg")) beginFreshCallSession();
    audioOutput.checked = true;
    handsFree = !scenarioRunning;
    micMuted = false;
    micUnavailable = "";
    voiceReady = false;
    recognitionRetries = 0;
    interimVoice = "";
    conversationLang = $("caller").value === "+919800000003" ? "hi-IN" : "en-IN";
    unlockAudio();
    stopSpeaking();
    notice("");
    callEnded = false;
    endReason = "";
    latencyShownForCall = null;
    $("latency").textContent = "first response: –";
    sessionSeen = true;
    const gen = ++callGen;
    const sid = "SIM-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    callSid = sid;
    clearSafetyWhy(sid);
    clearEmergencyBanner();
    refreshSeq++;
    ending = false;
    const from = $("caller").value;
    const greetingId = sid + ":greeting";
    greetingPromise = makePending(greetingId);
    activeCaller = from;
    let buffer = "";

    const promise = new Promise((resolve) => {
      let socket;
      let settled = false;
      const finish = (ok) => { if (!settled) { settled = true; clearTimeout(openTimer); resolve(ok); } };
      const current = () => gen === callGen && ws === socket;
      try {
        socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/sim" + headerlessQuery);
      } catch {
        clearPending();
        setCallUi(false);
        notice("Couldn't start the call. Check that the NightBell server is running and try again.");
        resolve(false);
        return;
      }
      ws = socket;
      const openTimer = setTimeout(() => {
        if (settled) return;
        if (current()) {
          hangup();
          notice("The connection timed out. Please try starting the call again.");
        }
        finish(false);
      }, 8000);

      socket.onopen = () => {
        if (!current()) { try { socket.close(); } catch {} finish(false); return; }
        setCallUi(true);
        flushOutbound();
        showCallStarted(sid, from);
        const g = pending.get(greetingId);
        if (g) g.sentAt = performance.now();
        socket.send(JSON.stringify({ type: "setup", sessionId: "VX-" + sid, callSid: sid, from, to: "+918000000000", direction: "inbound", customParameters: {} }));
        finish(true);
      };

      socket.onmessage = (ev) => {
        if (!current()) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.callSid && msg.callSid !== sid) return;

        if (msg.type === "dashboard_event" && msg.event) {
          handle(msg.event);
          return;
        }
        if (msg.type === "state" && msg.state) {
          applyLiveState(msg.state);
          return;
        }
        if (msg.type === "text") {
          const id = msg.requestId || greetingId;
          measure(id);
          if (msg.token) buffer += msg.token;
          if (msg.last) {
            if (msg.state) applyLiveState(msg.state);
            const full = String(msg.reply || buffer).trim();
            buffer = "";
            voiceReady = true;
            if (msg.language === "hi-IN" || msg.language === "en-IN") conversationLang = msg.language;
            else if (full) conversationLang = langOf(full);
            if (recognition && recognition.lang !== conversationLang) pauseRecognition();
            const entry = pending.get(id);
            if (entry) {
              entry.received = true;
              clearTimeout(entry.timer);
              pending.delete(id);
            }
            let playback = audioQueue;
            if (full) {
              const messageId = msg.messageId || (sid + ":local:" + (++requestSeq));
              addMsg("agent", full, metadata(msg.engine, msg.totalMs, msg.language), messageId);
              ensureLatencyShown(msg.totalMs);
              if (!spokenMessages.has(messageId)) {
                remember(spokenMessages, messageId);
                playback = speak(full);
              }
            }
            void refresh();
            // v12 FIFO queue: the next queued caller message is sent as soon as this reply is on screen,
            // without waiting for audio playback, so rapid sends are answered one-by-one and never dropped.
            if (entry) entry.resolve();
            Promise.resolve(playback).catch(() => {}).then(() => {
              if (current()) updateAgentStatus();
            });
            updateAgentStatus();
          }
          return;
        }
        if (msg.type === "ignored") {
          const entry = pending.get(msg.requestId);
          if (entry) entry.resolve();
          updateAgentStatus();
          return;
        }
        if (msg.type === "end") {
          let info = {};
          try { info = JSON.parse(msg.handoffData || "{}"); } catch {}
          const handoff = info.reasonCode === "live-agent-handoff";
          ending = true;
          addSys(handoff ? "↪ Handoff to night supervisor" : "Call completed by agent");
          // Transition to the ended state immediately: no waiting on audio, no stuck "Listening".
          endCallNow(handoff ? "handoff" : "completed");
          void refresh();
        }
      };

      socket.onerror = () => {
        if (!current()) return;
        if (!settled) notice("Couldn't connect to NightBell. Please try again.");
      };
      socket.onclose = () => {
        if (!current()) return;
        ws = null;
        ending = false;
        handsFree = false;
        stopRecognition();
        clearPending();
        if (transcript.querySelector(".msg")) callEnded = true;
        setCallUi(false);
        finish(false);
        void refresh();
      };
    });
    connection = promise;
    setCallUi(false);
    try { return await promise; }
    finally { if (connection === promise) connection = null; }
  }

  /** End the current call in the UI right away and show the ended bar. */
  function endCallNow(reason) {
    const old = ws;
    handsFree = false;
    const hadCall = !!callSid && !!transcript.querySelector(".msg");
    if (callSid) remember(retiredCalls, callSid);
    callGen++;
    ws = null;
    connection = null;
    ending = false;
    stopRecognition();
    clearPending();
    clearPromptQueue();
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.close(); } catch {}
    }
    endReason = reason === "handoff" ? "handoff" : "completed";
    if (hadCall) {
      callEnded = true;
      if (!transcript.querySelector(".sys.ended-line")) {
        addSys(endReason === "handoff" ? "↪ Transferred to night supervisor" : "📴 Call ended");
        const last = transcript.lastElementChild;
        if (last && last.classList.contains("sys")) last.classList.add("ended-line");
      }
    }
    renderStickyAck([]);
    setCallUi(false);
    syncStage();
  }

  function pauseRecognition() {
    clearTimeout(listenTimer);
    listenTimer = null;
    clearTimeout(endpointTimer);
    endpointTimer = null;
    micActive = false;
    interimVoice = "";
    if (recognition) {
      const r = recognition;
      recognition = null;
      try { r.abort(); } catch {}
    }
  }

  function stopRecognition() {
    pauseRecognition();
  }

  function hangup(completed = false) {
    const old = ws;
    handsFree = false;
    const hadCall = !!callSid && !!transcript.querySelector(".msg");
    if (callSid) remember(retiredCalls, callSid);
    callGen++;
    ws = null;
    connection = null;
    ending = false;
    stopRecognition();
    stopSpeaking();
    clearPending();
    clearPromptQueue();
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try { old.close(); } catch {}
    }
    if (hadCall) {
      callEnded = true;
      if (!transcript.querySelector(".sys.ended-line")) {
        addSys(completed === true ? "📴 Call ended" : "📴 Call ended (hung up)");
        const last = transcript.lastElementChild;
        if (last && last.classList.contains("sys")) last.classList.add("ended-line");
      }
    }
    audioState = "idle";
    renderStickyAck([]);
    setCallUi(false);
  }

  async function ensureCall() {
    if (inCall && ws && ws.readyState === WebSocket.OPEN && !ending) return true;
    return !!(await startCall());
  }

  const outboundQueue = []; // legacy: prompts submitted while the socket is still connecting (drained by the FIFO queue)

  // FIFO queue of caller messages. Every submit is shown immediately and sent one turn after another,
  // so rapid Send presses are never dropped and never block the composer.
  const pendingUtteranceQueue = [];
  let drainingPrompts = false;
  let promptQueueGen = 0;

  function updateQueueBadge() {
    const badge = $("queueBadge");
    if (!badge) return;
    const waiting = pendingUtteranceQueue.length;
    badge.hidden = waiting === 0;
    badge.textContent = waiting ? "Queued (" + waiting + ")" : "";
  }

  function clearPromptQueue() {
    promptQueueGen++;
    for (const item of pendingUtteranceQueue.splice(0)) item.resolve();
    outboundQueue.length = 0;
    drainingPrompts = false;
    updateQueueBadge();
  }

  function flushOutbound() {
    void drainPromptQueue();
  }

  function sendPrompt(text) {
    text = String(text || "").trim();
    if (!text || ending || (callEnded && !inCall)) return Promise.resolve();
    if (!ws || (ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING)) return Promise.resolve();
    pauseRecognition();
    // Every submitted caller message gets its own bubble immediately, in submission order.
    addMsg("caller", text);
    const promise = new Promise((resolve) => { pendingUtteranceQueue.push({ text, resolve }); });
    updateQueueBadge();
    void drainPromptQueue();
    return promise;
  }

  async function drainPromptQueue() {
    if (drainingPrompts) return;
    drainingPrompts = true;
    const gen = promptQueueGen;
    try {
      while (pendingUtteranceQueue.length && gen === promptQueueGen) {
        if (!ws || ending) break;
        if (ws.readyState === WebSocket.CONNECTING) {
          const socket = ws;
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 8000);
            socket.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
            socket.addEventListener("close", () => { clearTimeout(t); resolve(); }, { once: true });
          });
          continue;
        }
        if (ws.readyState !== WebSocket.OPEN) break;
        const item = pendingUtteranceQueue.shift();
        updateQueueBadge();
        const id = callSid + ":req:" + (++requestSeq);
        const done = makePending(id);
        transmitPrompt(item.text, id, null);
        await done; // one turn after another: wait for this reply before sending the next message
        if (gen !== promptQueueGen) { item.resolve(); break; }
        item.resolve();
      }
    } finally {
      if (gen === promptQueueGen) {
        drainingPrompts = false;
        if (pendingUtteranceQueue.length && (!ws || ending || ws.readyState > WebSocket.OPEN)) clearPromptQueue();
        updateQueueBadge();
        syncHandsFree();
      }
    }
  }

  function transmitPrompt(text, id, resolveQueued) {
    if (resolveQueued) {
      id = callSid + ":req:" + (++requestSeq);
      const done = makePending(id);
      done.then(resolveQueued);
    }
    const lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : undefined;
    try {
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: text.slice(0, 10000), lang, last: true, requestId: id }));
    } catch {
      const e = pending.get(id);
      if (e) e.resolve();
      notice("Couldn't send that message. Please start a new call.");
    }
  }

  function sendDigit(digit) {
    if (!inCall || !ws || ws.readyState !== WebSocket.OPEN || ending) return;
    pauseRecognition();
    const id = callSid + ":req:" + (++requestSeq);
    makePending(id);
    addSys("⌨️ Caller pressed " + digit);
    ws.send(JSON.stringify({ type: "dtmf", digit, requestId: id }));
  }

  function interrupt(silent) {
    stopSpeaking();
    audioState = "idle";
    setPreparingVoice(false);
    document.body.dataset.bargeIn = "interrupted";
    if (!ws || ws.readyState !== WebSocket.OPEN) { updateAgentStatus(); return; }
    // Stop playback and cancel any reply the server is still generating, matching a real barge-in.
    ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "", durationUntilInterruptMs: 0, local: true }));
    if (!silent) addSys("✋ Barge-in — listening…");
    updateAgentStatus();
  }

  function clearConversation() {
    transcript.innerHTML = '<p class="empty">Start a call to see the conversation.</p>';
    actions.innerHTML = '<p class="empty">Tool calls appear here as the agent works.</p>';
    actionMap.clear();
    $("latency").textContent = "first response: –";
    syncStage();
  }

  function stopScenario() {
    scenarioGen++;
    scenarioRunning = false;
    $("scenario").disabled = false;
    syncStage();
  }

  let greetingPromise = Promise.resolve();

  const spokenCallbacks = new Set();

  async function resetAll(keepScenario = false) {
    invalidateAckRequests();
    if (keepScenario !== true) stopScenario();
    hangup();
    callSid = null;
    if ($("utterance")) $("utterance").value = "";
    if ($("caller")) $("caller").value = "+919800000001"; // Reset always returns to Priya, the default demo caller
    micUnavailable = "";
    micMuted = false;
    micActive = false;
    voiceReady = false;
    seenTickets.clear();
    seenActions.clear();
    spokenCallbacks.clear();
    lastToolCount = 0;
    clearPromptQueue();
    clearSafetyWhy();
    clearEmergencyBanner();
    renderStickyAck([]);
    if ($("ticketCount")) $("ticketCount").textContent = "0";
    if (lastState) lastState = { ...lastState, tickets: [], activeTicketCount: 0, guardrailDecision: "CLEAR", escalations: [], actions: [], safetyTrace: null, safetyHistory: [] };
    callEnded = false;
    endReason = "";
    latencyShownForCall = null;
    resetVoiceNow();
    sessionSeen = false;
    callStartedShown = null;
    earlyEvents.length = 0;
    notice("");
    clearConversation();
    refreshSeq++;
    renderState({ ...(lastState || {}), tickets: [], activeTicketCount: 0, guardrailDecision: "CLEAR", escalations: [], actions: [], safetyTrace: null, safetyHistory: [],
      technicians: ((lastState && lastState.technicians) || []).map(t => ({ ...t, busy: false })) });
    clearSafetyWhy();
    clearEmergencyBanner();
    syncStage();
    setCallUi(false);

    const previous = resetting;
    const job = (async () => {
      try {
        if (previous) await previous;
        const r = await fetch("/api/reset" + sessionQuery, { method: "POST", cache: "no-store" });
        if (!r.ok) throw new Error("reset failed");
        const data = await r.json();
        if (typeof data.epoch === "number") currentEpoch = data.epoch;
        refreshSeq++;
        await refresh();
        if (!ws && !inCall) {
          sessionSeen = false;
          callEnded = false;
          clearConversation();
          if ($("utterance")) $("utterance").value = "";
        }
        if (!ws && !inCall && lastState && !(lastState.tickets || []).length && $("ticketCount")) $("ticketCount").textContent = "0";
        clearSafetyWhy();
        clearEmergencyBanner();
        syncStage();
        return true;
      } catch {
        notice("Reset couldn't reach the server. Please click Reset data to try again.");
        return false;
      }
    })();
    resetting = job;
    try { await job; }
    finally {
      if (resetting === job) resetting = null;
      if (!ws) setCallUi(false);
      $("scenario").disabled = scenarioRunning;
      if (!inCall && !ws) $("start").disabled = false;
    }
  }

  $("start").onclick = () => { if (!inCall) startCall(); };
  if ($("startAgain")) $("startAgain").onclick = () => { if (!inCall) { unlockAudio(); startCall(); } };
  if ($("scenarioAgain")) $("scenarioAgain").onclick = () => { if (!scenarioRunning) $("scenario").click(); };
  $("hangup").onclick = () => { stopScenario(); hangup(false); void refresh(); };
  $("interrupt").onclick = () => interrupt(false);
  const submitUtterance = () => {
    const v = $("utterance").value;
    if (!v.trim()) return false;
    $("utterance").value = ""; // cleared immediately, even when earlier messages are still being answered
    sendPrompt(v);
    return true;
  };
  $("say").onsubmit = (e) => {
    e.preventDefault();
    submitUtterance();
  };
  // Never drop the first Send click, even if a live callback shifts layout between pointerdown and pointerup.
  (() => {
    const btn = $("sendBtn");
    let armed = false;
    let submittedByPointer = 0;
    btn.addEventListener("pointerdown", (e) => {
      if (btn.disabled) return;
      armed = true;
      if (e.pointerType !== "mouse" || document.activeElement === $("utterance")) e.preventDefault();
    });
    btn.addEventListener("pointerup", () => {
      if (!armed) return;
      armed = false;
      if (btn.disabled) return;
      if (submitUtterance()) submittedByPointer = performance.now();
    });
    btn.addEventListener("pointercancel", () => { armed = false; });
    btn.addEventListener("click", (e) => {
      if (performance.now() - submittedByPointer < 700) { e.preventDefault(); }
    });
  })();
  document.querySelectorAll("[data-digit]").forEach((b) => (b.onclick = () => sendDigit(b.dataset.digit)));
  document.querySelectorAll("[data-say]").forEach((b) => (b.onclick = async () => {
    // Goodbye / status chips never start a new call after the previous one ended.
    if (isStatusOrGoodbyeChip(b) && !(inCall && !ending && ws && ws.readyState === WebSocket.OPEN)) return;
    const preferred = b.dataset.caller;
    if (preferred) {
      if ((inCall || ws) && currentCaller() !== preferred) {
        stopScenario();
        hangup();
      }
      $("caller").value = preferred;
    }
    const wasLive = inCall && !ending && !!ws && ws.readyState === WebSocket.OPEN;
    if (await ensureCall()) {
      // Outside a call the chip starts one: let the welcome greeting land first so it always comes before the caller bubble.
      if (!wasLive) { try { await greetingPromise; } catch {} }
      if (inCall && !ending) await sendPrompt(b.dataset.say);
      // Two-step demo chips: send the follow-up (mid-call escalation) after the first reply has been spoken.
      if (b.dataset.follow && inCall && !ending) {
        try { await audioQueue; } catch {}
        await delay(900);
        if (inCall && !ending) sendPrompt(b.dataset.follow);
      }
    }
  }));
  $("reset").onclick = () => resetAll();
  let activeCaller = null;
  function currentCaller() { return activeCaller; }

  function langForCaller() { return conversationLang; }

  function handsFreeActive() {
    return handsFree && !scenarioRunning && inCall && !ending && !!ws && ws.readyState === WebSocket.OPEN;
  }

  function canAutoListen() {
    return handsFreeActive() && voiceReady && !micMuted && !micUnavailable
      && pending.size === 0 && pendingUtteranceQueue.length === 0 && !drainingPrompts
      && queuedAudio === 0 && audioState !== "speaking";
  }

  function markMicUnavailable(reason) {
    pauseRecognition();
    micUnavailable = reason;
    updateAgentStatus();
  }

  // One controller keeps the microphone, playback and UI in sync.
  function syncHandsFree() {
    const bar = $("voiceBar");
    if (!bar) return;
    const live = inCall && !ending;
    const demo = live && (scenarioRunning || !handsFree);
    bar.hidden = !live;
    const mic = $("mic");
    if (live && !demo && !micUnavailable) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        micUnavailable = "Speech recognition isn't supported in this browser.";
      } else if (!window.isSecureContext) {
        micUnavailable = "Microphone access requires a secure connection.";
      }
    }

    const busy = pending.size > 0 || pendingUtteranceQueue.length > 0 || drainingPrompts || queuedAudio > 0 || audioState === "speaking";
    if (recognition && (!handsFreeActive() || micMuted || busy)) pauseRecognition();
    if (!canAutoListen()) {
      clearTimeout(listenTimer);
      listenTimer = null;
    } else if (!recognition && !listenTimer) {
      const gen = callGen;
      listenTimer = setTimeout(() => {
        listenTimer = null;
        if (gen === callGen && canAutoListen() && !recognition) startAutoListen();
      }, Math.min(2000, 300 + recognitionRetries * 500));
    }

    let state = "idle", label = "";
    if (demo) { state = "demo"; label = "Mic off — scripted demo"; }
    else if (live && micUnavailable) { state = "unavailable"; label = "Mic off — type or retry"; }
    else if (live && micMuted) { state = "muted"; label = "Microphone muted — type or unmute"; }
    else if (live && micActive) {
      state = "listening";
      label = interimVoice || (conversationLang === "hi-IN" ? "Listening… बोलिए, मैं सुन रही हूँ" : "Listening… go ahead, I'm here");
    } else if (live && (audioState === "speaking")) { state = "speaking"; label = "NightBell is speaking"; }
    else if (live && busy) { state = "thinking"; label = "NightBell is responding…"; }
    else if (live) { state = "starting"; label = "Starting microphone…"; }

    bar.dataset.state = state;
    const status = $("micStatus");
    const statusText = $("micStatusText");
    if (statusText.textContent !== label) statusText.textContent = label;
    status.title = micUnavailable || label;
    document.body.dataset.voice = state;

    // Mute button is ALWAYS visible during an active call (disabled with clear tooltip when mic is unavailable/demo).
    mic.hidden = !live;
    const retryBtn = $("retryMic");
    if (retryBtn) {
      retryBtn.hidden = !(live && !demo && !!micUnavailable);
      retryBtn.disabled = !live || demo;
    }
    const text = micMuted ? "🎤 Unmute mic" : "🎙️ Mute mic";
    if (mic.textContent !== text) mic.textContent = text;
    mic.disabled = !live || demo || !!micUnavailable;
    mic.setAttribute("aria-pressed", String(micMuted));
    mic.setAttribute("aria-label", micUnavailable ? "Mic unavailable" : micMuted ? "Unmute mic" : "Mute mic");
    mic.title = micUnavailable ? "Mic unavailable" : demo ? "Mic off during scripted demo" : micMuted ? "Turn the microphone back on" : "Mute your microphone; spoken replies will continue";
  }

  function startAutoListen() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { markMicUnavailable("Speech recognition isn't supported in this browser."); return; }
    const gen = callGen;
    let rec;
    try {
      rec = new SR();
      rec.lang = langForCaller();
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;
    } catch (e) {
      markMicUnavailable(e && e.name === "NotAllowedError"
        ? "Microphone permission was denied." : "Could not start the microphone.");
      return;
    }
    recognition = rec;
    let finals = new Map();
    let interim = "";
    let finished = false;
    let failure = "";
    let hadSpeech = false;
    const valid = () => gen === callGen && recognition === rec;
    const finalText = () => [...finals.entries()].sort((a,b) => a[0]-b[0]).map(e => e[1]).join(" ").trim();

    const finish = () => {
      if (finished || !valid()) return;
      finished = true;
      clearTimeout(endpointTimer);
      endpointTimer = null;
      const text = finalText();
      recognition = null;
      micActive = false;
      interimVoice = "";
      if (text && handsFreeActive() && !micMuted) {
        recognitionRetries = 0;
        void sendPrompt(text);
      } else {
        if (!hadSpeech) recognitionRetries = Math.min(recognitionRetries + (failure === "no-speech" ? 0 : 1), 4);
      }
      updateAgentStatus();
    };

    rec.onstart = () => {
      if (!valid()) return;
      micActive = true;
      syncHandsFree();
    };
    rec.onresult = (e) => {
      if (!valid()) return;
      interim = "";
      for (let i = 0; i < e.results.length; i++) {
        const result = e.results[i];
        const t = result && result[0] ? String(result[0].transcript || "").trim() : "";
        if (result && result.isFinal) {
          if (t) finals.set(i, t);
        } else if (t) interim += (interim ? " " : "") + t;
      }
      const combined = [finalText(), interim].filter(Boolean).join(" ").trim();
      if (combined) { hadSpeech = true; recognitionRetries = 0; }
      micActive = true;
      interimVoice = combined;
      clearTimeout(endpointTimer);
      endpointTimer = null;
      if (finalText() && !interim) {
        // Allow a short natural pause before treating the utterance as a completed turn.
        endpointTimer = setTimeout(() => {
          if (!valid()) return;
          try { rec.stop(); } catch { finish(); return; }
          endpointTimer = setTimeout(() => {
            if (!valid()) return;
            finish();
            try { rec.abort(); } catch {}
          }, 700);
        }, 650);
      }
      syncHandsFree();
    };
    rec.onerror = (e) => {
      if (!valid()) return;
      failure = e && e.error ? e.error : "unknown";
      if (failure === "no-speech" || failure === "aborted") {
        if (failure === "aborted") recognitionRetries = Math.min(4, recognitionRetries + 1);
        return;
      }
      if ((failure === "network") && recognitionRetries < 2 && !finalText()) {
        recognitionRetries++;
        return;
      }
      const reason = failure === "not-allowed" || failure === "service-not-allowed"
        ? "Microphone permission was denied. Allow microphone access in your browser settings, or type your message."
        : failure === "audio-capture"
          ? "No microphone was found. Connect a microphone or type your message."
          : "The microphone stopped (" + failure + "). You can type your message.";
      if (finalText()) {
        finish();
      }
      markMicUnavailable(reason);
    };
    rec.onend = finish;
    try {
      rec.start();
    } catch (e) {
      markMicUnavailable(e && e.name === "NotAllowedError"
        ? "Microphone permission was denied." : "Could not start the microphone.");
    }
    syncHandsFree();
  }

  $("mic").onclick = () => {
    if (!handsFreeActive() || micUnavailable) return;
    micMuted = !micMuted;
    if (micMuted) pauseRecognition();
    updateAgentStatus();
  };
  if ($("retryMic")) {
    $("retryMic").onclick = () => {
      if (!inCall || ending) return;
      micUnavailable = "";
      micMuted = false;
      recognitionRetries = 0;
      updateAgentStatus();
    };
  }

  window.addEventListener("pagehide", () => {
    handsFree = false;
    stopRecognition();
  });

  // Scripted demo for the video: greeting -> leak -> electrical hazard escalation -> status -> goodbye
  $("scenario").onclick = async () => {
    if (scenarioRunning) return;
    unlockAudio();
    const demo = ++scenarioGen;
    scenarioRunning = true;
    $("scenario").disabled = true;
    const alive = () => demo === scenarioGen && scenarioRunning;
    try {
      await resetAll(true);
      if (!alive()) return;
      $("caller").value = "+919800000001";
      if (!await startCall() || !alive()) return;
      await greetingPromise;
      await audioQueue;
      await delay(1800);

      const lines = [
        ["Hi, water is leaking from my kitchen ceiling and it's spreading across the floor.", 1800],
        ["Wait, also the kitchen lights are flickering and there's water near the switch board.", 2000],
        ["Okay. What's the status now?", 1800],
      ];
      for (const [line, pause] of lines) {
        if (!alive() || !inCall) return;
        await sendPrompt(line);
        if (!alive()) return;
        await audioQueue;
        if (pause) await delay(pause);
      }
      // v20: scripted demo only — close the loop with a simulated technician Accept (1) and the resident callback
      // while the call is still on screen (after goodbye the ended call's events are no longer rendered).
      // Manual calls are untouched: they still wait for a real Accept / Decline / Timeout.
      await audioQueue;
      await delay(1200);
      if (!alive() || !inCall) return;
      await demoTechnicianAccept();
      await delay(1800);
      if (!alive() || !inCall) return;
      await sendPrompt("That's all, thank you, bye.");
      if (!alive()) return;
      await audioQueue;
    } catch {
      if (alive()) notice("The scripted demo stopped unexpectedly. Click Reset data and try again.");
    } finally {
      if (demo === scenarioGen) {
        scenarioRunning = false;
        $("scenario").disabled = false;
        updateAgentStatus();
        syncStage();
      }
    }
  };

  async function demoTechnicianAccept() {
    try {
      const state = await (await fetch("/api/state" + sessionQuery, { cache: "no-store" })).json();
      const ticket = (state.tickets || []).find((k) => k.priority === "emergency" && k.ackStatus === "pending_ack" && isActiveTicket(k));
      if (!ticket) return;
      const name = String(ticket.technicianName || "The technician").replace(/\s*\(.*?\)\s*/g, " ").trim();
      addSys("📟 Technician " + name + " pressed 1 (Accept) · simulated for the scripted demo");
      await sendAck(ticket.id, "accept");
      await refresh();
    } catch {
      // The demo still ends cleanly if the simulated acknowledgement cannot be saved.
    }
  }

  function callerLabel(from) {
    const sel = $("caller");
    const opt = sel && [...sel.options].find((o) => o.value === from);
    const digits = String(from || "").replace(/\D/g, "");
    const masked = digits.length >= 4 ? "••••" + digits.slice(-4) : "unknown";
    return { masked, name: opt ? opt.textContent : "" };
  }

  /** Render "Call started" immediately when the simulator socket opens, so it always precedes any caller or agent line. */
  function showCallStarted(sid, from) {
    if (callStartedShown === sid) return;
    callStartedShown = sid;
    const { masked, name } = callerLabel(from);
    const known = /unknown/i.test(name) || !name ? "" : " · " + name.replace(/\s*\(([^)]*)\)\s*$/, " ($1)");
    addSys("📞 Call started (simulator) from " + masked + known);
    const queued = earlyEvents.splice(0);
    for (const e of queued) handle(e);
  }

  /** Apply a dashboard snapshot synchronously (same render cycle as the agent text that follows or precedes it). */
  function applyLiveState(st) {
    if (!st || typeof st !== "object") return;
    if (resetting && typeof st.epoch === "number" && currentEpoch !== null && st.epoch < currentEpoch) return;
    if (typeof st.epoch === "number" && currentEpoch !== null && st.epoch < currentEpoch) return;
    if (typeof st.epoch === "number") currentEpoch = st.epoch;
    refreshSeq++; // any slower /api/state response that started earlier is now stale
    const merged = { ...(lastState || {}), ...st };
    if (lastState && lastState.engines && !st.engines) merged.engines = lastState.engines;
    lastState = merged;
    renderState(merged);
  }

  // ---- dashboard events (SSE), mirrored over the simulator WebSocket
  let refreshSeq = 0;
  let lastState = null;
  let sseConnected = false;

  let es = null;
  let eventsGen = 0;
  async function connectEvents() {
    const gen = ++eventsGen;
    if (es) { try { es.close(); } catch {} }
    let query = headerlessQuery;
    if (currentSessionId === "default" && adminToken) {
      const ticket = await mintStreamTicket();
      if (gen !== eventsGen) return;
      if (ticket) query += "&stream_token=" + encodeURIComponent(ticket);
    }
    if (currentSessionId === "default" && operatorProtected) return;
    es = new EventSource("/events" + headerlessQuery + query.slice(sessionQuery.length));
    es.onopen = onEventsOpen;
    es.onerror = onEventsError;
    es.onmessage = onEventsMessage;
  }
  function onEventsOpen() {
    sseConnected = true;
    $("conn").textContent = "dashboard live";
    $("conn").className = "pill on";
    void refresh();
  };
  let ticketReconnectTimer = null;
  function onEventsError() {
    // v25: a single-use stream ticket cannot be replayed by EventSource's automatic retry;
    // close it and reconnect with a freshly minted ticket.
    if (currentSessionId === "default" && adminToken && es) {
      try { es.close(); } catch {}
      if (!ticketReconnectTimer) ticketReconnectTimer = setTimeout(() => { ticketReconnectTimer = null; if (!operatorProtected) void connectEvents(); }, 1500);
    }
    sseConnected = false;
    $("conn").textContent = "dashboard syncing";
    $("conn").className = "pill";
    void refresh();
  };
  function onEventsMessage(ev) {
    let e; try { e = JSON.parse(ev.data); } catch { return; }
    handle(e);
  }
  connectEvents();

  function newSessionId() {
    try { if (crypto && crypto.randomUUID) return "s-" + crypto.randomUUID().replace(/-/g, ""); } catch {}
    return "s-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  /**
   * v18: End call -> Start new call begins a brand-new server session, so the new call never inherits
   * the ended call's tickets, escalations, guardrail history or agent state. The transcript is cleared
   * so only the new call's "Call started" line and greeting are shown.
   */
  function beginFreshCallSession() {
    if (requestedSession) currentSessionId = requestedSession;
    else currentSessionId = newSessionId();
    sessionQuery = "?session=" + encodeURIComponent(currentSessionId);
    headerlessQuery = sessionQuery;
    document.body.dataset.session = currentSessionId;
    currentEpoch = null;
    seenTickets.clear();
    seenActions.clear();
    spokenCallbacks.clear();
    lastToolCount = 0;
    retiredCalls.clear?.();
    callStartedShown = null;
    earlyEvents.length = 0;
    lastState = null;
    transcript.innerHTML = "";
    actions.innerHTML = '<p class="empty">Tool calls appear here as the agent works.</p>';
    actionMap.clear();
    clearSafetyWhy();
    clearEmergencyBanner();
    renderStickyAck([]);
    connectEvents();
  }

  function callerIsStale(e) {
    if (!e.callSid) return false;
    if (retiredCalls.has(e.callSid)) return true;
    // Once this page runs a simulator call, ignore events from other simulator calls.
    if (callSid && e.callSid !== callSid) {
      if (e.channel === "simulator" || String(e.callSid).startsWith("SIM-")) return true;
    }
    return false;
  }

  function emergencyAckPillText(e) {
    const known = lastState && (lastState.tickets || []).find(t => t.id === e.ticketId);
    const emergency = (e.priority || (known && known.priority)) === "emergency";
    if (!emergency) return null;
    const name = String(e.technician || (known && known.technicianName) || "technician").replace(/\s*\(.*\)\s*$/, "");
    if (e.event === "dispatch_requested" && e.ackStatus === "pending_ack") return "Emergency alert sent · awaiting ACK from " + name;
    if (e.event === "accepted" && e.ackStatus === "accepted") return "Emergency dispatched · " + name + " en route";
    return null;
  }
  function handle(e) {
    if (!e || typeof e !== "object") return;
    if (requestedSession && !inCall && !ws && (e.type === "transcript" || e.type === "safety" || e.type === "call_started")) {
      sessionSeen = true;
      if (e.callSid) {
        whyOwner = e.callSid;
        whyCleared = false;
      }
    }
    if (e.type === "reset") {
      if (typeof e.epoch === "number" && currentEpoch !== null && e.epoch <= currentEpoch) return;
      if (typeof e.epoch === "number") currentEpoch = e.epoch;
      if (!resetting) {
        stopScenario();
        hangup();
        clearConversation();
      }
      clearSafetyWhy();
      clearEmergencyBanner();
      refreshSeq++;
      void refresh();
      return;
    }
    if (e.id) {
      if (seenEvents.has(e.id)) return;
      remember(seenEvents, e.id);
    }
    if (typeof e.epoch === "number" && currentEpoch !== null && e.epoch < currentEpoch) return;
    if (callerIsStale(e)) return;

    switch (e.type) {
      case "call_started":
        if (e.callSid && e.callSid !== callSid && (!String(e.callSid).startsWith("SIM-") || (requestedSession && !inCall))
            && ((requestedSession && !inCall) || !(e.at && Date.parse(e.at) < pageOpenedAt)) && whyOwner !== e.callSid) {
          clearSafetyWhy(e.callSid);
          clearEmergencyBanner();
        }
        // An explicitly selected session replays its existing conversation, including calls already in progress.
        if (requestedSession || !(e.at && Date.parse(e.at) < pageOpenedAt)) sessionSeen = true;
        if (e.callSid && e.callSid === callSid && callStartedShown === callSid) break; // already rendered locally on socket open
        if (e.callSid && e.callSid === callSid) callStartedShown = callSid;
        addSys("📞 Call started (" + e.channel + ") from " + e.caller + (e.knownResident ? " · recognised as " + e.knownResident.name + ", " + e.knownResident.flat : ""));
        break;
      case "transcript":
        if (e.role === "agent") {
          const ownCall = e.callSid && e.callSid === callSid;
          // Skip the SSE copy for our own simulator call while its socket is open: it can arrive before the
          // WebSocket state frame and would show the agent's ticket announcement ahead of the ticket card.
          if (ownCall && ws && ws.readyState === WebSocket.OPEN) {
            if (!ownCall || !inCall) void refresh();
            break;
          }
          addMsg("agent", e.text, metadata(e.engine, e.totalMs, e.language), e.messageId || e.id);
          if (!ownCall || !inCall) void refresh();
        } else if (e.role === "caller" && e.callSid !== callSid) {
          addMsg("caller", e.text);
        }
        break;
      case "interrupt":
        if (!e.local) addSys("✋ Barge-in — listening…");
        break;
      case "response_cancelled": {
        const entry = e.requestId && pending.get(e.requestId);
        if (entry) entry.resolve();
        updateAgentStatus();
        break;
      }
      case "tool":
        addAction(e);
        renderActions();
        updateRailCounts();
        void refresh();
        break;
      case "latency":
        // The simulator measures latency locally; SSE supplies it for real phone calls.
        if (e.firstAudioMs !== undefined && e.callSid !== callSid) showLatency(e.firstAudioMs);
        break;
      case "safety":
        addSys("🚨 Safety guardrail: " + (e.flags || []).map(hazardLabel).join(", "));
        void refresh();
        break;
      case "llm_fallback":
        console.warn("[nightbell] LLM " + e.from + " unavailable (" + e.reason + "), falling back");
        break;
      case "call_ended":
        addSys("📴 Call ended · " + e.turns + " turns" + (e.ticketId ? " · ticket " + e.ticketId : ""));
        void refresh();
        break;
      case "ticket_ack": {
        const emergencyText = emergencyAckPillText(e);
        if (e.event === "dispatch_requested") {
          for (const old of transcript.querySelectorAll(".sys[data-ack-ticket]")) {
            if (old.dataset.ackTicket === e.ticketId && old.dataset.ackState === "pending_ack") old.dataset.ackState = "rerouted";
          }
        }
        if (emergencyText) {
          const previous = [...transcript.querySelectorAll(".sys[data-ack-ticket]")].reverse()
            .find(el => el.dataset.ackTicket === e.ticketId && el.dataset.ackState === "pending_ack");
          if (e.event === "accepted" && previous) {
            // The pending pill transitions only after the technician accepts.
            previous.textContent = "✅ " + emergencyText + " · " + e.ticketId;
            previous.dataset.ackState = "accepted";
          } else {
            addSys((e.event === "accepted" ? "✅ " : "📟 ") + emergencyText + " · " + e.ticketId);
            const pill = transcript.lastElementChild;
            if (pill) {
              pill.dataset.ackTicket = e.ticketId;
              pill.dataset.ackState = e.ackStatus;
            }
          }
        } else {
          if (e.event === "declined_supervisor" || e.event === "timeout_supervisor") {
            for (const pill of transcript.querySelectorAll(".sys[data-ack-ticket]")) {
              if (pill.dataset.ackTicket === e.ticketId && pill.dataset.ackState === "pending_ack") {
                pill.dataset.ackState = "rerouted";
              }
            }
          }
          addSys((e.event === "accepted" ? "✅ " : e.event === "dispatch_requested" ? "📟 " : "⚡ ") + (e.message || "Dispatch update for " + e.ticketId));
        }
        void refresh();
        break;
      }
      case "resident_callback":
        if (e.event !== "queued" && e.message) {
          const cbKey = (e.ticketId || "") + "|" + e.message;
          if (!spokenCallbacks.has(cbKey)) {
            spokenCallbacks.add(cbKey);
            clearEmpty(transcript);
            const row = document.createElement("div");
            row.className = "msg agent callback-msg spring-in";
            row.dataset.callback = "true";
            row.innerHTML = '<div class="cb-badge">📲 Callback to resident · simulated in-app update</div><div class="text"></div><div class="meta"></div>';
            row.querySelector(".text").textContent = e.message;
            row.querySelector(".meta").textContent = "NightBell · closed-loop resident update";
            transcript.appendChild(row);
            scrollTranscriptToBottom();
            window.__lastResidentCallbackSpoken = e.message;
            if (audioOutput.checked && !autoplayBlocked) {
              try { speak(e.message); } catch {}
            }
          }
        }
        void refresh();
        break;
      case "state": case "escalation":
        void refresh();
        break;
    }
  }

  function addAction(e) {
    const key = e.id || JSON.stringify(e);
    actionMap.set(key, e);
  }

  function renderActions() {
    if (!actionMap.size) {
      if (!actions.querySelector(".empty")) actions.innerHTML = '<p class="empty">Tool calls appear here as the agent works.</p>';
      return;
    }
    const list = [...actionMap.values()].slice(-100).reverse();
    const fragment = document.createDocumentFragment();
    for (const e of list) {
      const d = document.createElement("div");
      const akey = (e.id ?? "") + "|" + e.name + "|" + (e.at ?? "") + "|" + (e.ms ?? "");
      const afresh = !seenActions.has(akey);
      seenActions.add(akey);
      d.className = "action" + (e.ok ? "" : " fail") + (afresh ? " spring-in" : "");
      d.innerHTML = '<span class="ms"></span><code></code> <span></span>';
      d.querySelector(".ms").textContent = (e.ms ?? 0) + " ms";
      d.querySelector("code").textContent = e.name + "(" + compactArgs(e.args) + ")";
      d.querySelector("span:last-child").textContent = "→ " + e.summary;
      fragment.appendChild(d);
    }
    actions.replaceChildren(fragment);
  }

  function compactArgs(a) {
    if (!a || typeof a !== "object") return "";
    return Object.entries(a).map(([k, v]) => k + "=" + JSON.stringify(v)).join(", ").slice(0, 90);
  }

  // ---- Safety Guardrail · Why: clause-by-clause explanation of the latest life-safety decision
  let whySeq = null;
  let whyOwner = null;
  let whyCleared = true;
  const WHY_ICON = { crisis: "💙", structural: "🏚️", intrusion: "🚨", wildlife: "🐍", vulnerable_lockout: "🔐", gas: "🧯", fire: "🔥", electrical_hazard: "⚡", lift_entrapment: "🛗", medical: "🩺", flooding: "🌊" };
  // v20: plain-English labels for internal hazard tokens shown in the UI.
  const HAZARD_UI_LABEL = { crisis: "Personal crisis", structural: "Structural collapse", intrusion: "Break-in", wildlife: "Snake or wildlife", vulnerable_lockout: "Vulnerable lockout", gas: "Gas leak", fire: "Fire or smoke", electrical_hazard: "Electrical hazard", lift_entrapment: "Lift entrapment", medical: "Medical emergency", flooding: "Major flooding", hazardous_fumes: "Hazardous fumes" };
  function hazardLabel(flag) {
    if (!flag || flag === "undefined") return "Hazard";
    const known = HAZARD_UI_LABEL[flag];
    if (known) return known;
    const pretty = String(flag).replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
    return /undefined/i.test(pretty) ? "Hazard" : pretty;
  }
  function whyVerdict(outcome) {
    return outcome === "escalated" ? "🚨 EMERGENCY_LOCKED"
      : outcome === "suppressed" ? "✓ False alarm suppressed" : "✓ Clear";
  }
  function whyClause(c, compact = false) {
    const li = document.createElement("li");
    li.className = "why-clause " + c.status; if (compact) li.setAttribute("role", "listitem");
    const txt = document.createElement("span");
    txt.className = "why-text";
    txt.textContent = c.text;
    li.appendChild(txt);
    if (!compact) {
      const tag = document.createElement("span");
      tag.className = "why-tag";
      if (c.status === "negated") tag.textContent = "negated";
      else if (c.status === "hazard") tag.textContent = (WHY_ICON[c.hazardType] ? WHY_ICON[c.hazardType] + " " : "") + hazardLabel(c.hazardType);
      else tag.textContent = "no hazard";
      li.appendChild(tag);
    }
    if (c.reason || compact) li.title = compact ? c.text + (c.reason ? " · " + c.reason : "") : c.reason;
    return li;
  }
  function renderSafetyWhy(trace, history) {
    const card = $("safetyWhy");
    const mini = $("whyMini");
    if (!card) return;
    if (!trace || !Array.isArray(trace.clauses)) {
      card.hidden = true;
      delete card.dataset.outcome;
      card.classList.remove("spring-in");
      whySeq = null;
      for (const id of ["whyOutcome", "whyUtterance", "whyClauses", "whySummary", "whyHistoryList", "whyMini"]) {
        const el = $(id);
        if (el) el.replaceChildren();
      }
      $("whyUtterance").removeAttribute("title");
      $("whyOutcome").className = "why-outcome";
      $("whyHistory").hidden = true;
      $("whyHistory").open = false;
      $("whyHistoryCount").textContent = "0";
      if (mini) { mini.hidden = true; delete mini.dataset.outcome; }
      return;
    }
    card.hidden = false;
    card.dataset.outcome = trace.outcome;
    if (whySeq !== null && trace.seq !== whySeq) {
      card.classList.remove("spring-in");
      void card.offsetWidth;
      card.classList.add("spring-in");
    }
    whySeq = trace.seq ?? null;
    const outcome = $("whyOutcome");
    outcome.className = "why-outcome " + trace.outcome;
    outcome.textContent = whyVerdict(trace.outcome);
    const utt = $("whyUtterance");
    utt.textContent = "“" + String(trace.utterance || "") + "”";
    utt.title = utt.textContent;
    const list = $("whyClauses");
    list.replaceChildren(...trace.clauses.map((c) => whyClause(c)));
    $("whySummary").textContent = trace.summary || "";

    if (mini) {
      const show = ["suppressed", "escalated", "clear"].includes(trace.outcome);
      mini.hidden = !show;
      if (show) {
        const badge = document.createElement("strong");
        badge.className = "why-mini-verdict";
        badge.textContent = trace.outcome === "clear" ? "✓ Clear · no life-safety hazard" : whyVerdict(trace.outcome);
        const hazards = trace.clauses.filter((c) => c.status === "hazard");
        const negated = trace.clauses.filter((c) => c.status === "negated");
        const relevant = trace.outcome === "escalated" ? [...hazards, ...negated]
          : trace.outcome === "suppressed" ? [...negated, ...hazards] : trace.clauses;
        const pills = document.createElement("ul");
        pills.className = "why-mini-clauses";
        pills.setAttribute("role", "list");
        pills.append(...relevant.map((c) => whyClause(c, true)));
        mini.dataset.outcome = trace.outcome;
        mini.replaceChildren(badge, pills);
      } else {
        mini.replaceChildren();
        delete mini.dataset.outcome;
      }
    }

    const earlier = (history || []).filter((h) => h && h.seq !== trace.seq);
    const hist = $("whyHistory");
    hist.hidden = earlier.length === 0;
    $("whyHistoryCount").textContent = earlier.length;
    const ol = $("whyHistoryList");
    const signature = JSON.stringify(earlier);
    if (ol.dataset.signature === signature) return;
    ol.dataset.signature = signature;
    ol.innerHTML = "";
    for (const h of earlier.slice().reverse()) {
      const li = document.createElement("li");
      li.className = "why-hist " + h.outcome;
      const b = document.createElement("b");
      b.textContent = whyVerdict(h.outcome);
      li.appendChild(b);
      li.appendChild(document.createTextNode(" “" + String(h.utterance || "") + "”"));
      const clauses = document.createElement("ul");
      clauses.className = "why-clauses why-hist-clauses";
      clauses.append(...(Array.isArray(h.clauses) ? h.clauses : []).map((c) => whyClause(c)));
      li.appendChild(clauses);
      if (h.summary) {
        const summary = document.createElement("div");
        summary.className = "why-hist-summary";
        summary.textContent = h.summary;
        li.appendChild(summary);
      }
      ol.appendChild(li);
    }
  }
  function clearSafetyWhy(owner = null) {
    whyOwner = owner;
    whyCleared = true;
    renderSafetyWhy(null, []);
    delete $("whyHistoryList").dataset.signature;
    $("whyHistory").open = false;
  }
  let bannerExpanded = false;
  let bannerState = null;
  const bannerToggle = (() => {
    const details = $("emergencyDetails");
    const latest = document.createElement("span");
    latest.className = "em-latest";
    const id = document.createElement("span");
    id.className = "em-ticket-id";
    const status = document.createElement("span");
    status.className = "em-status";
    latest.append(id, status);
    const all = document.createElement("span");
    all.className = "em-all";
    all.hidden = true;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "em-more-pill";
    toggle.id = "emergencyBannerToggle";
    toggle.setAttribute("aria-controls", "emergencyDetails");
    toggle.setAttribute("aria-expanded", "false");
    toggle.hidden = true;
    details.replaceChildren(latest, all, toggle);
    return toggle;
  })();

  function setBannerText(el, value) {
    if (el.textContent !== value) el.textContent = value;
  }

  function renderEmergencyBanner(s, active) {
    const banner = $("emergencyBanner");
    const details = $("emergencyDetails");
    const latest = details.querySelector(".em-latest");
    const all = details.querySelector(".em-all");
    bannerState = { s, active };
    if (!active.length) bannerExpanded = false;
    if (active.length <= 1) bannerExpanded = false;
    banner.classList.toggle("expanded", bannerExpanded);
    banner.classList.toggle("has-details", active.length > 0);
    if (!active.length) {
      bannerToggle.hidden = true;
      bannerToggle.setAttribute("aria-expanded", "false");
      setBannerText(latest.querySelector(".em-ticket-id"), "");
      setBannerText(latest.querySelector(".em-status"), "");
      setBannerText(all, "");
      return;
    }
    const current = active[active.length - 1];
    const ticket = current.ticket;
    const emergency = current.priority === "emergency";
    const status = emergency
      ? "Emergency · Supervisor"
      : "Supervisor follow-up";
    const id = current.ticketId && current.ticketId !== "-" ? current.ticketId : "";
    const ended = banner.classList.contains("ended") ? " · Call ended" : "";
    const fullLabel = (id ? id + " · " : "") + status + ended;
    setBannerText(latest.querySelector(".em-ticket-id"), id || status + ended);
    setBannerText(latest.querySelector(".em-status"), id ? " · " + status + ended : "");
    const fmtEsc = (x) =>
      (x.ticketId && x.ticketId !== "-" ? x.ticketId + " · " : "")
      + (x.priority === "emergency" ? "Emergency" : "Supervisor follow-up")
      + " · " + x.flat + " · " + x.reason
      + (x.notified && x.notified.length ? " · notified " + x.notified.join(" + ") : "");
    latest.title = fmtEsc(current) + (ticket && ticket.technicianName ? " · " + ticket.technicianName : "") || fullLabel;
    latest.hidden = bannerExpanded;
    all.hidden = !bannerExpanded;
    const expandedItems = [current, ...active.slice(0, -1)];
    while (all.children.length > expandedItems.length) all.lastElementChild.remove();
    expandedItems.forEach((item, index) => {
      let row = all.children[index];
      if (!row) {
        row = document.createElement("span");
        row.className = "em-all-row";
        const rowId = document.createElement("span");
        rowId.className = "em-row-id";
        const rowText = document.createElement("span");
        row.append(rowId, rowText);
        all.appendChild(row);
      }
      const hasId = item.ticketId && item.ticketId !== "-";
      const full = fmtEsc(item);
      setBannerText(row.children[0], hasId ? item.ticketId : "");
      setBannerText(row.children[1], hasId ? full.slice(item.ticketId.length) : full);
    });
    bannerToggle.hidden = active.length <= 1;
    const toggleLabel = bannerExpanded ? "Show less" : "+" + (active.length - 1) + " more";
    setBannerText(bannerToggle, toggleLabel);
    bannerToggle.setAttribute("aria-expanded", String(bannerExpanded));
  }

  let bannerPress = null;
  let bannerHandledPointer = 0;
  function toggleEmergencyBanner() {
    if (bannerToggle.hidden || !bannerState || bannerState.active.length <= 1) return;
    bannerExpanded = !bannerExpanded;
    renderEmergencyBanner(bannerState.s, bannerState.active);
  }
  document.addEventListener("pointerdown", (event) => {
    bannerHandledPointer = 0;
    const toggle = event.target instanceof Element ? event.target.closest("#emergencyBanner .em-more-pill") : null;
    bannerPress = toggle && event.button === 0 && event.isPrimary !== false
      ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
  }, true);
  document.addEventListener("pointerup", (event) => {
    const press = bannerPress;
    bannerPress = null;
    if (!press || press.id !== event.pointerId) return;
    const rect = bannerToggle.getBoundingClientRect();
    const inside = event.clientX >= rect.left && event.clientX <= rect.right
      && event.clientY >= rect.top && event.clientY <= rect.bottom;
    const stationary = Math.abs(event.clientX - press.x) <= 12 && Math.abs(event.clientY - press.y) <= 12;
    if (inside || stationary) {
      bannerHandledPointer = Date.now();
      toggleEmergencyBanner();
    }
  }, true);
  document.addEventListener("pointercancel", () => { bannerPress = null; }, true);
  $("emergencyBanner").addEventListener("click", (event) => {
    if (event.detail > 0 && bannerHandledPointer && Date.now() - bannerHandledPointer < 1000) {
      bannerHandledPointer = 0;
      return;
    }
    const toggle = event.target instanceof Element ? event.target.closest(".em-more-pill") : null;
    if (toggle) toggleEmergencyBanner();
  });

  function clearEmergencyBanner() {
    const banner = $("emergencyBanner");
    bannerExpanded = false;
    banner.hidden = true;
    banner.classList.remove("ended", "expanded");
    renderEmergencyBanner(null, []);
  }

  const loopBusy = new Set();
  function isActiveTicket(t) {
    return !["cancelled", "canceled", "resolved", "closed"].includes(String(t && t.status || "").toLowerCase());
  }
  function loopPill(k) {
    const declined = (k.declinedTechnicianIds || []).length;
    if (k.ackStatus === "pending_ack") return ["pending", declined ? "⏳ Re-routed to backup · awaiting ACK" : "⏳ Awaiting tech ACK"];
    if (k.ackStatus === "accepted") return ["accepted", "✓ Tech accepted · " + (k.callbackStatus === "sent" ? "Resident notified" : "Resident callback pending")];
    if (k.ackStatus === "escalated_supervisor") return ["escalated", "⚡ Escalated to Night Supervisor" + (k.callbackStatus && k.callbackStatus !== "none" ? " · Resident callback sent" : "")];
    return null;
  }
  function appendDispatchLoop(card, k) {
    if (["cancelled", "resolved"].includes(k.status)) return;
    const pill = loopPill(k);
    if (!pill) return;
    const box = document.createElement("div");
    box.className = "loop";
    box.dataset.loop = pill[0];
    const tag = document.createElement("span");
    tag.className = "loop-pill " + pill[0];
    tag.textContent = pill[1];
    if (k.ackStatus === "pending_ack" && k.technicianName) tag.title = "Waiting for " + k.technicianName + " to accept or decline";
    box.appendChild(tag);
    if (k.callbackMessage && k.callbackStatus === "sent") {
      const cb = document.createElement("div");
      cb.className = "loop-callback";
      cb.textContent = "📲 Resident callback (simulated in-app update): " + k.callbackMessage;
      box.appendChild(cb);
    }
    if (k.ackStatus === "pending_ack") {
      const actions = document.createElement("div");
      actions.className = "loop-actions";
      const sticky = $("stickyAckBar");
      if (sticky && !sticky.hidden) actions.hidden = true;
      actions.setAttribute("role", "group");
      actions.setAttribute("aria-label", "Simulate technician response for " + k.id);
      for (const [action, label, cls] of [["accept", "Tech Accept (1)", "ok"], ["decline", "Decline (2)", "warn"], ["timeout", "Simulate Timeout", "ghost"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "loop-btn " + cls;
        b.dataset.ack = action;
        b.dataset.ticket = k.id;
        b.textContent = label;
        b.disabled = loopBusy.has(k.id);
        b.onclick = () => sendAck(k.id, action);
        actions.appendChild(b);
      }
      box.appendChild(actions);
    }
    const hist = (k.ackHistory || []).filter((h) => !/^tech_call/.test(h.event)).slice(-3);
    if (hist.length) {
      const ol = document.createElement("ol");
      ol.className = "loop-history";
      for (const h of hist) {
        const li = document.createElement("li");
        li.textContent = h.note;
        ol.appendChild(li);
      }
      box.appendChild(ol);
    }
    card.appendChild(box);
  }
  let ackGeneration = 0;
  const ackRequests = new Map();

  function invalidateAckRequests() {
    ackGeneration++;
    for (const ctrl of ackRequests.values()) {
      for (const c of ctrl) c.abort();
    }
    ackRequests.clear();
    loopBusy.clear();
  }

  function ackStateChanged(before, after) {
    if (!before) return false;
    if (!after) return true;
    return before.ackStatus !== after.ackStatus
      || (before.dispatchAttempts ?? 0) !== (after.dispatchAttempts ?? 0)
      || before.technicianId !== after.technicianId
      || before.status !== after.status;
  }

  function markAckPending(ticketId, action) {
    if (typeof document === "undefined" || typeof CSS === "undefined") return;
    const label = action === "decline" ? "Declining…" : action === "accept" ? "Accepting…" : "Timing out…";
    const buttons = document.querySelectorAll('[data-ticket="' + CSS.escape(ticketId) + '"]');
    for (const b of buttons) {
      if (!(b instanceof HTMLButtonElement)) continue;
      if (!b.dataset.ack && !b.dataset.stickyAck) continue;
      b.disabled = true;
      const kind = b.dataset.ack || b.dataset.stickyAck;
      if (kind === action) {
        if (!b.dataset.label) b.dataset.label = b.textContent;
        b.textContent = label;
        b.setAttribute("aria-busy", "true");
      }
    }
  }

  async function sendAck(ticketId, action) {
    if (loopBusy.has(ticketId) || resetting) return;
    const generation = ackGeneration;
    const epoch = currentEpoch;
    const known = (lastState && lastState.tickets || []).find(t => t.id === ticketId);
    const before = known ? { ...known } : undefined;
    const controllers = new Set();
    ackRequests.set(ticketId, controllers);
    loopBusy.add(ticketId);
    markAckPending(ticketId, action);
    const stale = () => generation !== ackGeneration || Boolean(resetting)
      || (epoch !== null && currentEpoch !== null && epoch !== currentEpoch);
    const payload = { action };
    if (epoch !== null) payload.expectedEpoch = epoch;
    if (before) {
      payload.expectedAttempt = before.dispatchAttempts ?? 0;
      payload.expectedTechnicianId = before.technicianId ?? null;
    }

    async function request(url, options = {}) {
      const ctrl = new AbortController();
      controllers.add(ctrl);
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const r = await fetch(url, { ...options, cache: "no-store", signal: ctrl.signal });
        const data = await r.json();
        return { r, data };
      } finally {
        clearTimeout(timer);
        controllers.delete(ctrl);
      }
    }

    // The server may have committed the action even though its response was lost.
    async function reconcile() {
      try {
        const { r, data } = await request("/api/state" + sessionQuery);
        if (stale()) return true;
        if (!r.ok || !data) return false;
        if (epoch !== null && typeof data.epoch === "number" && data.epoch !== epoch) return true;
        const live = (data.tickets || []).find(t => t.id === ticketId);
        return ackStateChanged(before, live);
      } catch {
        return false;
      }
    }

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (stale()) return;
        try {
          const { r, data } = await request("/api/tickets/" + encodeURIComponent(ticketId) + "/ack" + sessionQuery, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
          });
          if (stale()) return;
          if (r.ok) return;
          if (r.status >= 500 && r.status <= 599) throw new Error("transient acknowledgement response");
          // A timer, emergency upgrade, or another click may already have changed this ticket.
          if ((r.status === 409 || r.status === 404) && await reconcile()) return;
          if (!stale()) addSys("The ticket status has changed or this response could not be saved. Please check the ticket and try again.");
          return;
        } catch (err) {
          if (stale()) return;
          // Browser or caller cancellation is not a server failure.
          if (err && err.name === "AbortError" && generation !== ackGeneration) return;
          await new Promise(resolve => setTimeout(resolve, 150));
          if (stale()) return;
          if (await reconcile()) return;
          if (stale()) return;
          if (attempt === 0) continue;
          addSys("I couldn't confirm that ticket update. Please check the ticket and try again.");
        }
      }
    } finally {
      if (generation === ackGeneration) {
        loopBusy.delete(ticketId);
        ackRequests.delete(ticketId);
      }
      if (!stale()) void refresh();
    }
  }

  function renderStickyAck(tickets) {
    const bar = $("stickyAckBar");
    const title = $("stickyAckTitle");
    const sub = $("stickyAckSub");
    const box = $("stickyAckActions");
    if (!bar || !title || !sub || !box) return;
    const callActive = inCall || (!!ws && ws.readyState === WebSocket.CONNECTING) || scenarioRunning;
    const pendingTicket = (tickets || []).find((k) => k.ackStatus === "pending_ack" && !["cancelled", "resolved"].includes(k.status));
    if (!callActive || callEnded || !pendingTicket) {
      bar.hidden = true;
      box.replaceChildren();
      return;
    }
    bar.hidden = false;
    title.textContent = "📟 Awaiting ACK · " + pendingTicket.id + " (" + pendingTicket.flat + ")";
    sub.textContent = (pendingTicket.technicianName || "Technician") + (pendingTicket.etaMin ? " · Est. " + pendingTicket.etaMin + "m once accepted" : "");
    box.replaceChildren();
    for (const [action, label, cls] of [["accept", "Accept (1)", "ok"], ["decline", "Decline (2)", "warn"], ["timeout", "Timeout", "ghost"]]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "loop-btn " + cls;
      b.dataset.stickyAck = action;
      b.dataset.ticket = pendingTicket.id;
      b.textContent = label;
      b.disabled = loopBusy.has(pendingTicket.id);
      b.onclick = () => sendAck(pendingTicket.id, action);
      box.appendChild(b);
    }
  }

  function renderState(s) {
    if (s.engines) $("engine").textContent = s.engines.length ? "engine: " + s.engines.map((x) => x.provider).join(" → ") + " → Deterministic safety rules" : "Deterministic safety rules";
    const lastAgent = [...transcript.querySelectorAll(".msg.agent .meta")].pop();
    if (lastAgent && inCall) {
      const m = lastAgent.textContent.match(/engine:\s*([^·]+)/);
      if (m && s.engines && !s.engines.length) $("engine").textContent = "Deterministic safety rules";
      else if (m) $("engine").title = "Last reply engine: " + m[1].trim();
    }
    const tickets = s.tickets || [];
    $("ticketCount").textContent = typeof s.activeTicketCount === "number" ? s.activeTicketCount : tickets.filter(isActiveTicket).length;
    renderStickyAck(tickets);
    const t = $("tickets");
    t.innerHTML = tickets.length ? "" : '<p class="empty">No tickets yet.</p>';
    for (const k of tickets) {
      const d = document.createElement("div");
      const fresh = !seenTickets.has(k.id);
      seenTickets.add(k.id);
      d.className = "ticket " + k.priority + (fresh ? " spring-in" : "");
      d.dataset.ticketId = k.id;
      d.innerHTML = '<div class="row"><span class="id"></span><span class="badge"></span></div><div class="desc"></div><div class="note"></div>';
      d.querySelector(".id").textContent = k.id + " · " + k.flat + " · " + k.trade;
      const badge = d.querySelector(".badge");
      badge.classList.add(k.status === "escalated" ? "escalated" : k.priority);
      const statusLabel = (k.status === "dispatched" && k.ackStatus === "pending_ack")
        ? "awaiting ACK"
        : ((k.status === "dispatched" || k.status === "en_route") && k.ackStatus === "accepted")
          ? "en route"
          : k.status;
      badge.textContent = statusLabel + " · " + k.priority;
      d.querySelector(".desc").textContent = k.residentName + " — " + k.issue;
      const etaLabel = (k.etaMin && !["cancelled", "resolved"].includes(k.status))
        ? (k.ackStatus === "accepted" ? " · ETA " + k.etaMin + " min" : k.ackStatus === "pending_ack" ? " · Est. " + k.etaMin + "m once accepted" : "")
        : "";
      d.querySelector(".note").textContent = (k.technicianName ? "👷 " + k.technicianName + etaLabel : "Unassigned") + (k.safetyFlags.length ? " · 🚨 " + k.safetyFlags.map(hazardLabel).join(", ") : "");
      const recentNotes = k.notes.slice(-3);
      const verification = k.notes.filter((n) => /photo id/i.test(n.text));
      const displayNotes = [...verification.filter((n) => !recentNotes.includes(n)), ...recentNotes];
      for (const n of displayNotes) {
        const nn = document.createElement("div");
        nn.className = /photo id/i.test(n.text) ? "note verify-note" : "note";
        nn.textContent = (/photo id/i.test(n.text) ? "🪪 " : "• ") + n.text;
        d.appendChild(nn);
      }
      appendDispatchLoop(d, k);
      t.appendChild(d);
    }

    const crew = $("crew");
    crew.innerHTML = "";
    for (const c of s.technicians || []) {
      const d = document.createElement("div");
      d.className = "tech";
      // v20: a technician who declined or missed the ACK stays "declined"/"unavailable" while that ticket is still open.
      let refused = "";
      if (!c.busy) {
        for (const k of tickets) {
          if (!isActiveTicket(k) || !(k.declinedTechnicianIds || []).includes(c.id)) continue;
          const hist = (k.ackHistory || []).filter((h) => (h.event === "declined" || h.event === "timeout") && String(h.actor || "").startsWith(c.name));
          const last = hist[hist.length - 1];
          refused = last && last.event === "timeout" ? "unavailable" : "declined";
        }
      }
      const st = !c.onShift ? "off shift" : c.busy ? "on a job" : refused || "available";
      d.innerHTML = "<span></span><span class='s'></span>";
      d.children[0].textContent = c.name + " · " + c.trade;
      d.children[1].textContent = st;
      d.children[1].style.color = st === "available" ? "var(--ok)" : st === "on a job" ? "var(--warn)" : (st === "declined" || st === "unavailable") ? "var(--warn)" : "var(--muted)";
      crew.appendChild(d);
    }

    const esc = $("escalations");
    esc.innerHTML = "";
    const active = [];
    for (const x of s.escalations || []) {
      const ticket = tickets.find(k => k.id === x.ticketId);
      const isActive = !ticket || !["cancelled", "resolved"].includes(ticket.status);
      const previousCall = whyOwner && x.callSid && x.callSid !== whyOwner;
      if (isActive && !previousCall) active.push({ ...x, ticket, isActive, priority: ticket ? ticket.priority : "emergency", ackEscalation: /acknowledg/i.test(x.reason || "") });
      const d = document.createElement("div");
      d.className = "esc";
      d.textContent = "🚨 " + x.id + (x.ticketId && x.ticketId !== "-" ? " · " + x.ticketId : "") + " · " + x.flat + " · " + x.reason + " · notified " + x.notified.join(" + ") + (isActive ? "" : " · closed");
      esc.appendChild(d);
    }
    // v17: one banner entry per ticket. A ticket can hold both its emergency escalation and a later
    // acknowledgement-timeout escalation; keep only the latest entry for each ticketId.
    const latestByTicket = new Map();
    active.forEach((x, index) => {
      const key = x.ticketId && x.ticketId !== "-" ? "t:" + x.ticketId : "e:" + (x.id || index);
      const prev = latestByTicket.get(key);
      if (!prev || String(x.at || "") >= String(prev.item.at || "")) latestByTicket.set(key, { item: x, index: prev ? prev.index : index });
    });
    const bannerActive = [...latestByTicket.values()].sort((a, b) => a.index - b.index).map((v) => v.item);
    const banner = $("emergencyBanner");
    banner.hidden = bannerActive.length === 0;
    // v12: "LIVE EMERGENCY ESCALATION" only when an active escalation belongs to an emergency-priority ticket.
    const anyEmergency = active.some(x => x.priority === "emergency" && !x.ackEscalation) || active.some(x => x.priority === "emergency");
    banner.dataset.kind = active.length && !anyEmergency ? "unacknowledged" : "emergency";
    banner.classList.toggle("unacknowledged", banner.dataset.kind === "unacknowledged");
    syncStage();
    if (bannerActive.length) {
      renderEmergencyBanner(s, bannerActive);
    } else {
      renderEmergencyBanner(s, []);
    }

    let whyTrace = s.safetyTrace || null;
    let whyHist = Array.isArray(s.safetyHistory) ? s.safetyHistory : [];
    if (requestedSession && !inCall && !ws && !resetting) {
      if (tickets.length || s.safetyTrace || (s.escalations || []).length) sessionSeen = true;
      if (s.safetyCallSid) whyOwner = s.safetyCallSid;
      if (whyTrace || s.safetyCallSid) whyCleared = false;
    }
    if (whyOwner) {
      if (whyTrace && whyTrace.callSid !== whyOwner) whyTrace = null;
      whyHist = whyHist.filter((h) => h && h.callSid === whyOwner);
    } else if (whyCleared) {
      whyTrace = null;
      whyHist = [];
    }
    // v19: the visible guardrail must agree with the active emergency tickets.
    const lockedTickets = tickets.filter((t) => isActiveTicket(t)
      && (t.priority === "emergency" || Boolean(t.emergencyType) || (Array.isArray(t.safetyFlags) && t.safetyFlags.length > 0))
      && (!t.callSid || t.callSid === (whyOwner || s.safetyCallSid || t.callSid)));
    if (lockedTickets.length && (whyTrace || !whyCleared)) {
      const flags = [...new Set(lockedTickets.flatMap((t) => (t.safetyFlags && t.safetyFlags.length) ? t.safetyFlags : t.emergencyType ? [t.emergencyType] : []))];
      const base = whyTrace || { utterance: "", clauses: [], activeHazards: [], negatedHazards: [], summary: "" };
      whyTrace = {
        ...base,
        outcome: "escalated",
        decision: "EMERGENCY_LOCKED",
        activeHazards: [...new Set([...(base.activeHazards || []), ...flags])],
        summary: base.outcome === "escalated" ? base.summary
          : "EMERGENCY_LOCKED · active emergency " + lockedTickets.map((t) => t.id).join(", ") + " remains open · priority unchanged",
      };
    }
    renderSafetyWhy(whyTrace, whyHist);

    if (Array.isArray(s.actions)) {
      // Server snapshot is authoritative; preserve newer live events if a response raced with them.
      actionMap.clear();
      for (const e of s.actions) addAction(e);
      renderActions();
    }
    // Count badges only after both lists are rendered, so they always match the items on screen.
    updateRailCounts((s.technicians || []).filter((c) => c.onShift).length);
    syncStage();
  }


  // v25: an unauthenticated visit to ?session=default gets an intentional protected-mode notice,
  // not a broken-looking "dashboard offline" screen.
  function showOperatorProtected() {
    operatorProtected = true;
    if (es) { try { es.close(); } catch {} es = null; }
    sseConnected = false;
    document.body.dataset.protected = "true";
    $("conn").textContent = "operator session protected";
    $("conn").className = "pill";
    if (document.getElementById("operatorProtected")) return;
    const panel = document.createElement("section");
    panel.id = "operatorProtected";
    panel.className = "operator-protected";
    panel.setAttribute("role", "status");
    const h = document.createElement("h2");
    h.textContent = "Operator Session Protected — Admin Token Required";
    const p1 = document.createElement("p");
    p1.textContent = "session=default is the live Twilio operations feed. It is protected by NIGHTBELL_ADMIN_TOKEN, so transcripts, tickets and acknowledgement controls are not shown to visitors.";
    const p2 = document.createElement("p");
    p2.textContent = "To try NightBell, open an isolated demo session. It uses the same ConversationRelay-compatible handler and keeps your test separate from live calls.";
    const a = document.createElement("a");
    a.id = "openIsolatedDemo";
    a.className = "primary operator-protected-cta";
    a.href = "/";
    a.textContent = "Open isolated demo session";
    panel.append(h, p1, p2, a);
    const main = document.querySelector("main") || document.body;
    main.prepend(panel);
  }

  async function refresh() {
    const seq = ++refreshSeq;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const r = await fetch("/api/state" + sessionQuery, { cache: "no-store", signal: ctrl.signal });
      if (r.status === 401 && currentSessionId === "default") { showOperatorProtected(); return; }
      if (!r.ok) throw new Error("state unavailable");
      const s = await r.json();
      if (seq !== refreshSeq) return;
      if (resetting && typeof s.epoch === "number" && currentEpoch !== null && s.epoch < currentEpoch) return;
      if (typeof s.epoch === "number") currentEpoch = s.epoch;
      lastState = s;
      renderState(s);
      if (!sseConnected) {
        $("conn").textContent = "dashboard live (polling)";
        $("conn").className = "pill on";
      }
    } catch {
      if (seq === refreshSeq && !sseConnected) {
        $("conn").textContent = "dashboard offline";
        $("conn").className = "pill off";
      }
    } finally {
      clearTimeout(timer);
    }
  }

  if ($("caller")) $("caller").addEventListener("change", syncStage);
  if ($("tabCrew")) $("tabCrew").onclick = () => selectTab("crew");
  if ($("tabLog")) $("tabLog").onclick = () => selectTab("log");
  for (const id of ["tabCrew", "tabLog"]) {
    const tab = $(id);
    if (!tab) continue;
    tab.onkeydown = (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const next = id === "tabCrew" ? "log" : "crew";
        selectTab(next);
        $(next === "crew" ? "tabCrew" : "tabLog").focus();
      }
    };
  }
  // v13: keep the tools panel (and keypad 1 / 9 / 0) open on narrow screens so the keypad stays visible and clickable.
  if ($("toolsPanel")) $("toolsPanel").open = true;


  // ---- v2 visual craft: kinetic phrase, 3D orb tilt, scroll reveal, counter pop, spring-in bubbles
  (() => {
    const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // Kinetic rotating phrase (idle hero only). Text changes even when reduced motion is requested.
    const kinPhrase = document.getElementById("kinPhrase");
    if (kinPhrase) {
      const phrases = ["live in seconds", "bilingual EN + HI", "15/15 negation traps suppressed · 121/121 offline benchmark calls"];
      const motion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
      let idx = 0;
      let frame = 0;
      let frame2 = 0;
      const settle = () => {
        cancelAnimationFrame(frame);
        cancelAnimationFrame(frame2);
        kinPhrase.classList.remove("kin-swap");
      };
      if (motion) motion.addEventListener?.("change", settle);
      setInterval(() => {
        if (document.body.dataset.stage !== "idle") { settle(); return; }
        idx = (idx + 1) % phrases.length;
        settle();
        kinPhrase.textContent = phrases[idx];
        const heroTitle = kinPhrase.closest(".hero-title");
        if (heroTitle) heroTitle.setAttribute("aria-label", "After-hours voice dispatch, " + phrases[idx]);
        if (!motion || !motion.matches) {
          kinPhrase.classList.add("kin-swap");
          void kinPhrase.offsetWidth;
          frame = requestAnimationFrame(() => {
            frame2 = requestAnimationFrame(() => kinPhrase.classList.remove("kin-swap"));
          });
        }
      }, 2600);
    }

    // 3D orb: mouse-tilt parallax on fine pointers, gentle auto-orbit on touch / idle.
    const scene = document.getElementById("orbScene");
    const tilt = document.getElementById("orbTilt");
    if (scene && tilt && !reduceMotion) {
      const fine = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
      let hovering = false;
      let lastMove = 0;
      if (fine) {
        scene.addEventListener("pointermove", (e) => {
          const r = scene.getBoundingClientRect();
          const x = (e.clientX - r.left) / r.width - 0.5;
          const y = (e.clientY - r.top) / r.height - 0.5;
          hovering = true;
          lastMove = performance.now();
          tilt.style.setProperty("--ry", (x * 18).toFixed(2) + "deg");
          tilt.style.setProperty("--rx", (-y * 14).toFixed(2) + "deg");
        });
        scene.addEventListener("pointerleave", () => { hovering = false; });
      }
      const t0 = performance.now();
      const orbit = (now) => {
        if (document.body.dataset.stage === "idle" && !document.hidden && !(hovering && now - lastMove < 2500)) {
          const t = (now - t0) / 1000;
          tilt.style.setProperty("--ry", (Math.sin(t * 0.45) * 9).toFixed(2) + "deg");
          tilt.style.setProperty("--rx", (Math.cos(t * 0.35) * 5).toFixed(2) + "deg");
        }
        requestAnimationFrame(orbit);
      };
      requestAnimationFrame(orbit);
    }

    // Scroll reveal: above-the-fold elements show immediately; fallback reveals everything.
    const revealables = [...document.querySelectorAll(".reveal-on-scroll")];
    if (revealables.length) {
      if (reduceMotion || !("IntersectionObserver" in window)) {
        revealables.forEach((el) => el.classList.add("is-visible"));
      } else {
        document.documentElement.classList.add("reveal-ready");
        const io = new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (en.isIntersecting) { en.target.classList.add("is-visible"); io.unobserve(en.target); }
          }
        }, { threshold: 0.08, rootMargin: "0px 0px -4% 0px" });
        for (const el of revealables) {
          const r = el.getBoundingClientRect();
          if (r.top < window.innerHeight && r.bottom > 0) el.classList.add("is-visible");
          else io.observe(el);
        }
        setTimeout(() => revealables.forEach((el) => el.classList.add("is-visible")), 2500);
      }
    }

    // Counter pop when ticket count or first-response latency changes.
    const pop = (el) => {
      if (!el || reduceMotion) return;
      el.classList.remove("pop");
      void el.offsetWidth;
      el.classList.add("pop");
    };
    for (const id of ["ticketCount", "latency"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      let prev = el.textContent;
      new MutationObserver(() => {
        if (el.textContent !== prev) { prev = el.textContent; pop(el); }
      }).observe(el, { childList: true, characterData: true, subtree: true });
    }

    // Spring-in for newly added transcript bubbles and system lines.
    const transcriptEl = document.getElementById("transcript");
    if (transcriptEl) {
      new MutationObserver((muts) => {
        if (muts.some((m) => m.addedNodes.length && [...m.addedNodes].some((n) => n.nodeType === 1 && (n.classList.contains("msg") || n.classList.contains("sys"))))) {
          scrollTranscriptToBottom();
        }
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && (n.classList.contains("msg") || n.classList.contains("sys")) && !seenMessages.has(n)) {
              seenMessages.add(n);
              n.classList.add("spring-in");
            }
          }
        }
      }).observe(transcriptEl, { childList: true });

      // Streaming text and ACK/banner layout changes can resize the transcript after a bubble is added.
      // Follow those changes only when the reader was already at the bottom.
      let followLatest = true;
      transcriptEl.addEventListener("scroll", () => {
        followLatest = transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight <= 24;
      }, { passive: true });
      transcriptEl.addEventListener("animationend", () => {
        if (followLatest) scrollTranscriptToBottom();
      });
      new MutationObserver((muts) => {
        if (muts.some((m) => [...m.addedNodes].some((n) => n.nodeType === 1 && (n.classList.contains("msg") || n.classList.contains("sys"))))) followLatest = true;
      }).observe(transcriptEl, { childList: true });
      if (typeof ResizeObserver !== "undefined") {
        const follower = new ResizeObserver(() => {
          if (followLatest) scrollTranscriptToBottom();
        });
        follower.observe(transcriptEl);
      }
    }
  })();

  // Compact header pills on narrow screens so the single pill row stays readable (full text kept in title).
  (() => {
    const narrow = window.matchMedia("(max-width: 1100px)");
    const compact = (el) => {
      if (!el) return;
      if (el.dataset.full === undefined || el.textContent !== el.dataset.shown) el.dataset.full = el.textContent;
      const full = el.dataset.full;
      let out = full;
      if (narrow.matches) {
        if (el.id === "conn") out = full.replace(/^dashboard\s+/, "");
        else if (el.id === "engine") out = full.replace(/^engine:\s*/, "").replace(/\s*\(offline\)/, "");
        else if (el.id === "voiceNow") {
          out = full.replace(/^voice:\s*/, "").replace(/^Auto\s*\(([^)]*)\).*$/, "$1").replace(/Neural$/, "");
          if (window.innerWidth <= 420) out = out.replace(/^edge\s*·\s*/, "").replace(/^en-IN-/, "").replace(/Expressive$/, "");
        }
        else if (el.id === "latency") out = full.replace(/^first response:\s*/, "1st: ");
      }
      if (el.textContent !== out) el.textContent = out;
      el.dataset.shown = out;
      if (out !== full) el.title = full; else if (el.id !== "voiceNow") el.removeAttribute("title");
    };
    const all = () => ["conn", "engine", "voiceNow", "latency"].forEach((id) => compact($(id)));
    for (const id of ["conn", "engine", "voiceNow", "latency"]) {
      const el = $(id);
      if (el) new MutationObserver(() => compact(el)).observe(el, { childList: true, characterData: true, subtree: true });
    }
    narrow.addEventListener("change", all);
    all();
  })();

  setCallUi(false);
  void loadVoices();
  void refresh();
  setInterval(() => { void refresh(); }, 1500);

  // ---- "Try to fool it" Judge Mode: interactive deterministic guardrail tester (<5ms pre-LLM)
  const labToggle = $("labToggle");
  const labPanel = $("judgeLab");
  const labClose = $("labClose");
  const labForm = $("labForm");
  const labInput = $("labInput");
  const labResult = $("labResult");
  let labSeq = 0;
  let offlineP50 = null;
  function offlineP50Label() { return offlineP50 == null ? "…" : Number(offlineP50).toFixed(1); }
  fetch("/api/benchmark", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).then((b) => {
    if (!b || typeof b.p50 !== "number") return;
    offlineP50 = b.p50;
    const badge = document.querySelector(".lab-badge");
    if (badge) badge.textContent = "Deterministic · Pre-LLM · " + Number(b.p50).toFixed(1) + " ms p50 offline";
    const timing = $("labTiming");
    if (timing && /p50 offline/.test(timing.textContent || "")) timing.textContent = timing.textContent.replace(/\([\d.…]+ ms p50 offline\)/, "(" + Number(b.p50).toFixed(1) + " ms p50 offline)");
  }).catch(() => {});

  function setLabOpen(open) {
    if (!labPanel || !labToggle) return;
    labPanel.hidden = !open;
    labToggle.setAttribute("aria-expanded", String(open));
    if (open && labInput) labInput.focus();
  }

  async function inspectSafetyUtterance(text) {
    const clean = String(text || "").trim();
    if (!clean || !labResult) return;
    if (labInput) labInput.value = clean;
    try {
      const r = await fetch("/api/safety/analyze" + sessionQuery, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: clean }),
        cache: "no-store",
      });
      const data = await r.json();
      if (!r.ok || !data.ok) return;
      labResult.hidden = false;
      const dec = $("labDecision");
      // v26: monotonic sequence so tests and operators can tell a fresh lab result from the previous one.
      labSeq += 1;
      dec.dataset.labSeq = String(labSeq);
      dec.dataset.labInput = clean;
      dec.textContent = data.decision === "EMERGENCY_LOCKED"
        ? "🚨 EMERGENCY_LOCKED"
        : data.decision === "SUPPRESSED"
          ? "✓ SUPPRESSED (false alarm blocked)"
          : "✓ CLEAR";
      dec.className = "lab-decision " + data.decision.toLowerCase();
      $("labTiming").textContent = "Guardrail check: " + data.ms + " ms (" + offlineP50Label() + " ms p50 offline)";
      $("labMeta").textContent = "trade: " + (data.trade || "none") + " · priority: " + data.priority;
      const ul = $("labClauses");
      ul.replaceChildren();
      for (const c of (data.analysis && data.analysis.clauses) || []) {
        ul.appendChild(whyClause(c, false));
      }
      const summary = (data.analysis && data.analysis.summary) || "";
      $("labSummary").textContent = data.activeCallLocked
        ? (summary ? summary + " · " : "") + "Lab runs stateless — your active call remains EMERGENCY_LOCKED"
        : summary;
    } catch { /* ignore network hiccup */ }
  }

  if (labToggle) labToggle.onclick = () => setLabOpen(labPanel ? labPanel.hidden : false);
  if (labClose) labClose.onclick = () => setLabOpen(false);
  if (labForm) {
    labForm.onsubmit = (ev) => {
      ev.preventDefault();
      void inspectSafetyUtterance(labInput ? labInput.value : "");
    };
  }
  document.querySelectorAll(".lab-chip").forEach((btn) => {
    btn.onclick = () => void inspectSafetyUtterance(btn.dataset.lab || btn.textContent);
  });
})();
