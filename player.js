/* ============================================================
   Cloud — music player
   Opens when you tap an audio file. Plays the audio files of the folder you're in,
   with cover art, a moving ambient background, crossfade, full screen and a queue.
   Uses helpers from app.js ($, el, icon, signedUrl, …) and media.js (Media).
   ============================================================ */
"use strict";

const Player = (() => {
  const FADE_AUTO = 3.2;   // seconds of crossfade at the end of a song
  const FADE_SKIP = 0.9;   // seconds of crossfade when you skip by hand
  // A silent one-sample clip. Playing it inside the tap that opens the player "unlocks" the audio
  // elements, so iPhones and Safari let us start the real song a moment later.
  const SILENT = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
  // iPhones ignore script-controlled volume, so crossfading is only possible where it works.
  const canFade = (() => { try { const a = new Audio(); a.volume = 0.5; return a.volume === 0.5; } catch { return false; } })();

  const P = {
    wired: false, open: false, opener: null,
    queue: [], index: -1, decks: [], active: 0,
    token: 0, fade: null, autoStarted: false, unlocked: false, ended: false, userPaused: false,
    master: 1, muted: false, seeking: false, immersive: false, fsActive: false,
    layerA: true, coverA: true, idleTimer: 0, failStreak: 0, preloadFor: "",
    covers: new Map(),       // file id → Promise of { tags, coverUrl, palette }
    closeTimer: 0,
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const fmtTime = (s) => {
    if (!Number.isFinite(s) || s < 0) return "0:00";
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };
  const baseName = (name) => name.replace(/\.[^./\\]+$/, "");
  const activeDeck = () => P.decks[P.active];
  const current = () => P.queue[P.index] || null;
  const fileById = (id) => P.queue.find((f) => f.id === id) || null;
  const deckVol = (gain) => clamp(gain * (P.muted ? 0 : P.master), 0, 1);
  function setVol(deck, gain) { if (canFade) { try { deck.volume = deckVol(gain); } catch { /* ignore */ } } else deck.muted = P.muted; }

  /* ---------- Song details: cover art, title, artist, colours ---------- */
  function coverInfo(file) {
    let p = P.covers.get(file.id);
    if (!p) { p = loadCover(file); P.covers.set(file.id, p); }
    return p;
  }
  async function loadCover(file) {
    let tags = { title: "", artist: "", album: "", cover: null };
    try {
      const url = await signedUrl(file, 7200);
      tags = await Media.readAudioTags(Media.urlSource(url, Number(file.size) || 0));
    } catch { /* no tags: fall back to the file name */ }
    let coverUrl = null, palette = null;
    if (tags.cover) {
      try {
        const img = await Media.decodeImage(new Blob([tags.cover.bytes], { type: tags.cover.mime }), false);
        try {
          palette = Media.paletteFrom(img.src);
          const packed = await Media.packCanvas(Media.scaledCanvas(img.src, img.w, img.h, 1200));
          coverUrl = URL.createObjectURL(packed.blob);
        } finally { img.close(); }
      } catch { coverUrl = null; }
    }
    if (!coverUrl) {
      const g = await Media.generatedCover(`${file.name}|${file.id}`);
      coverUrl = URL.createObjectURL(g.blob);
      palette = g.palette;
    }
    if (!palette) palette = { colors: ["hsl(215 60% 50%)", "hsl(260 55% 48%)", "hsl(190 60% 45%)"], base: "hsl(220 30% 10%)" };
    return { tags, coverUrl, palette, generated: !tags.cover };
  }
  const audioUrl = (file) => signedUrl(file, 7200);

  /* ---------- Screen updates ---------- */
  function swapText(node, text) {
    if (node.textContent === text) return;
    node.textContent = text;
    node.classList.remove("swap");
    void node.offsetWidth;
    node.classList.add("swap");
  }
  function subtitleFor(file, tags) {
    const line = [tags && tags.artist, tags && tags.album].filter(Boolean).join(" — ");
    if (line) return line;
    const { ext } = fileKind(file.name);
    return `${(ext || "audio").toUpperCase()} · ${formatSize(file.size)}`;
  }
  function showCover(url) {
    const art = $("p-art");
    const imgs = art.querySelectorAll(".p-cover");
    const next = imgs[P.coverA ? 1 : 0], prev = imgs[P.coverA ? 0 : 1];
    const apply = () => { next.classList.add("on"); prev.classList.remove("on"); P.coverA = !P.coverA; art.classList.remove("loading"); };
    next.onload = null;
    next.src = url;
    if (typeof next.decode === "function") next.decode().then(apply, apply); else apply();
  }
  function showAmbient(info) {
    const a = $("p-layer-a"), b = $("p-layer-b");
    const next = P.layerA ? b : a, prev = P.layerA ? a : b;
    const [c1, c2, c3] = info.palette.colors;
    next.style.setProperty("--c1", c1); next.style.setProperty("--c2", c2); next.style.setProperty("--c3", c3);
    next.style.setProperty("--base", info.palette.base);
    next.querySelector(".p-bg").style.backgroundImage = `url("${info.coverUrl}")`;
    next.classList.add("on"); prev.classList.remove("on");
    P.layerA = !P.layerA;
    $("player").style.setProperty("--glow", c1);
  }
  function updateSession(file, info) {
    if (!("mediaSession" in navigator) || typeof MediaMetadata !== "function") return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: (info.tags && info.tags.title) || baseName(file.name),
        artist: (info.tags && info.tags.artist) || "Cloud",
        album: (info.tags && info.tags.album) || "",
        artwork: [{ src: info.coverUrl, sizes: "512x512" }],
      });
    } catch { /* ignore */ }
  }
  function updateQueueUi() {
    const total = P.queue.length;
    $("p-pos").textContent = total > 1 ? `${P.index + 1} of ${total}` : "";
    $("p-next").disabled = P.index >= total - 1;
    $("p-prev").classList.toggle("is-off", P.index <= 0);
    document.querySelectorAll("#p-queue-list .q-item").forEach((li, i) => {
      li.classList.toggle("current", i === P.index);
      const b = li.querySelector("button");
      if (i === P.index) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    });
    const cur = document.querySelector("#p-queue-list .q-item.current");
    if (cur && $("p-queue").classList.contains("open")) cur.scrollIntoView({ block: "nearest" });
  }
  function renderQueue() {
    const ol = $("p-queue-list");
    ol.replaceChildren();
    P.queue.forEach((f, i) => {
      const li = el("li", "q-item");
      const b = el("button");
      b.type = "button";
      const num = el("span", "q-num");
      num.append(el("span", "q-digit", String(i + 1)));
      const eq = el("span", "q-eq");
      eq.setAttribute("aria-hidden", "true");
      eq.append(el("i"), el("i"), el("i"));
      num.append(eq);
      const text = el("span", "q-text");
      text.append(el("span", "q-name", baseName(f.name)), el("span", "q-meta", formatSize(f.size)));
      b.append(num, text);
      b.addEventListener("click", () => { if (i === P.index) { toggle(); return; } startTrack(i, { fade: FADE_SKIP }); });
      li.append(b);
      ol.append(li);
    });
  }
  function updateTimes() {
    const d = activeDeck();
    const dur = Number.isFinite(d.duration) ? d.duration : 0;
    const t = d.currentTime || 0;
    $("p-cur").textContent = fmtTime(t);
    $("p-dur").textContent = dur ? fmtTime(dur) : "–:––";
    if (!P.seeking) {
      const range = $("p-seek");
      range.value = dur ? String(Math.round((t / dur) * 1000)) : "0";
      range.style.setProperty("--pct", `${dur ? (t / dur) * 100 : 0}%`);
      range.setAttribute("aria-valuetext", `${fmtTime(t)} of ${dur ? fmtTime(dur) : "unknown"}`);
    }
    let buf = 0;
    try { if (dur && d.buffered.length) buf = (d.buffered.end(d.buffered.length - 1) / dur) * 100; } catch { /* ignore */ }
    $("p-seek").style.setProperty("--buf", `${clamp(buf, 0, 100)}%`);
  }
  function updatePlayState() {
    const d = activeDeck();
    const playing = !d.paused && !d.ended;
    $("player").classList.toggle("playing", playing);
    const b = $("p-play");
    b.setAttribute("aria-label", playing ? "Pause" : "Play");
    b.title = playing ? "Pause" : "Play";
    if ("mediaSession" in navigator) { try { navigator.mediaSession.playbackState = playing ? "playing" : "paused"; } catch { /* ignore */ } }
  }
  function updatePosition() {
    if (!("mediaSession" in navigator) || typeof navigator.mediaSession.setPositionState !== "function") return;
    const d = activeDeck();
    if (!Number.isFinite(d.duration) || d.duration <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: d.duration, position: clamp(d.currentTime || 0, 0, d.duration), playbackRate: d.playbackRate || 1 }); } catch { /* ignore */ }
  }
  function setMessage(text) {
    const m = $("p-msg");
    m.textContent = text || "";
    m.classList.toggle("show", Boolean(text));
  }

  /* ---------- Audio engine: two decks so songs can overlap ---------- */
  function makeDeck() {
    const a = new Audio();
    a.preload = "auto";
    const mine = (fn) => () => { if (a.dataset.fid && a === activeDeck()) fn(); };
    a.addEventListener("timeupdate", mine(onTime));
    a.addEventListener("durationchange", mine(() => { updateTimes(); updatePosition(); }));
    a.addEventListener("loadedmetadata", mine(() => { updateTimes(); updatePosition(); }));
    a.addEventListener("progress", mine(updateTimes));
    a.addEventListener("play", mine(updatePlayState));
    a.addEventListener("pause", mine(updatePlayState));
    a.addEventListener("seeked", mine(updatePosition));
    a.addEventListener("playing", mine(() => { $("player").classList.remove("buffering"); setMessage(""); P.failStreak = 0; updatePlayState(); }));
    a.addEventListener("waiting", mine(() => { if (!a.paused) $("player").classList.add("buffering"); }));
    a.addEventListener("canplay", mine(() => $("player").classList.remove("buffering")));
    a.addEventListener("ended", mine(onEnded));
    a.addEventListener("error", () => onError(a));
    return a;
  }
  function ensureDecks() { if (!P.decks.length) P.decks = [makeDeck(), makeDeck()]; }
  function unlock() {
    if (P.unlocked) return;
    ensureDecks();
    P.unlocked = true;
    // Without script-controlled volume (iPhones) only one element is ever used, so only that one is unlocked.
    for (const d of (canFade ? P.decks : P.decks.slice(0, 1))) {
      d.src = SILENT;
      const p = d.play();
      // Stop the silent clip as soon as it has started, so it can't interfere with the song that follows.
      if (p && p.then) p.then(() => { if (d.getAttribute("src") === SILENT && !d.dataset.fid) { try { d.pause(); } catch { /* ignore */ } } }, () => {});
    }
  }
  function clearDeck(d) {
    if (!d) return;
    try { d.pause(); } catch { /* ignore */ }
    delete d.dataset.fid;
    delete d.dataset.retried;
    d.removeAttribute("src");
    try { d.load(); } catch { /* ignore */ }
  }
  function cancelFade(finish) {
    const f = P.fade;
    if (!f) return;
    clearInterval(f.timer);
    P.fade = null;
    if (finish) { clearDeck(f.out); setVol(f.inc, 1); }
  }
  function runFade(out, inc, seconds) {
    cancelFade(true);
    const t0 = performance.now(), ms = Math.max(60, seconds * 1000);
    setVol(inc, 0);
    const fade = { out, inc, timer: 0 };
    P.fade = fade;
    fade.timer = setInterval(() => {
      if (P.fade !== fade) { clearInterval(fade.timer); return; }
      const t = Math.min(1, (performance.now() - t0) / ms);
      setVol(inc, Math.sin((t * Math.PI) / 2));
      setVol(out, Math.cos((t * Math.PI) / 2));
      if (t >= 1) { cancelFade(true); preloadNext(); }
    }, 40);
  }
  function applyVolume() {
    const f = P.fade;
    if (f) return; // the fade loop applies it on its next tick
    setVol(activeDeck(), 1);
    $("p-vol").style.setProperty("--pct", `${(P.muted ? 0 : P.master) * 100}%`);
    $("p-vol").value = String(P.muted ? 0 : P.master);
    const mute = $("p-mute");
    mute.innerHTML = icon(P.muted || P.master === 0 ? "volumeMute" : "volume");
    mute.setAttribute("aria-label", P.muted ? "Unmute" : "Mute");
  }

  async function preloadNext() {
    if (!canFade || P.fade || !P.open) return;
    const next = P.queue[P.index + 1];
    const idle = P.decks[1 - P.active];
    if (!next || !idle || idle.dataset.fid === next.id) return;
    try {
      const url = await audioUrl(next);
      if (!P.open || P.fade || P.queue[P.index + 1] !== next || idle === activeDeck()) return;
      idle.dataset.fid = next.id;
      delete idle.dataset.retried;
      idle.src = url;
      idle.preload = "auto";
    } catch { /* it'll be fetched when needed */ }
  }

  async function startTrack(i, { fade = 0, auto = false, resumeAt = 0 } = {}) {
    const file = P.queue[i];
    if (!file) return;
    ensureDecks();
    const token = ++P.token;
    P.index = i;
    P.autoStarted = false;
    P.ended = false;
    P.userPaused = false;
    const outgoing = activeDeck();
    const wasPlaying = Boolean(outgoing.dataset.fid) && !outgoing.paused && !outgoing.ended && outgoing.currentTime > 0;

    // Show the new song straight away; details fill in as they arrive.
    swapText($("p-title"), baseName(file.name));
    swapText($("p-sub"), subtitleFor(file, null));
    $("p-download").disabled = false;
    updateQueueUi();
    setMessage("");
    const known = P.covers.get(file.id);
    $("p-art").classList.toggle("loading", !known);
    coverInfo(file).then((info) => {
      if (token !== P.token) return;
      swapText($("p-title"), (info.tags && info.tags.title) || baseName(file.name));
      swapText($("p-sub"), subtitleFor(file, info.tags));
      showCover(info.coverUrl);
      showAmbient(info);
      updateSession(file, info);
    }).catch(() => { if (token === P.token) $("p-art").classList.remove("loading"); });

    let url;
    try { url = await audioUrl(file); }
    catch (err) { if (token === P.token) fail(file, `Couldn't load this song: ${err.message || err}`, auto); return; }
    if (token !== P.token) return;

    const incoming = canFade ? P.decks[1 - P.active] : outgoing;
    const crossfade = canFade && fade > 0 && wasPlaying;
    if (incoming.dataset.fid !== file.id || !incoming.getAttribute("src") || incoming.getAttribute("src") === SILENT) {
      incoming.dataset.fid = file.id;
      delete incoming.dataset.retried;
      incoming.src = url;
    }
    try { incoming.currentTime = resumeAt || 0; } catch { /* set once metadata is ready */ }
    if (crossfade) {
      runFade(outgoing, incoming, fade);
    } else {
      cancelFade(true);
      if (outgoing !== incoming) clearDeck(outgoing);
      setVol(incoming, 1);
    }
    P.active = P.decks.indexOf(incoming);
    applyVolume();
    updateTimes();
    updatePlayState();
    try {
      await incoming.play();
    } catch (err) {
      if (token !== P.token) return;
      if (err && err.name === "AbortError") return;
      if (err && err.name === "NotAllowedError") { P.userPaused = true; setMessage("Tap play to start the music."); updatePlayState(); return; }
      fail(file, "This song can't be played in your browser.", auto);
      return;
    }
    if (token !== P.token) return;
    if (!crossfade) preloadNext();
  }

  function onTime() {
    const d = activeDeck();
    updateTimes();
    if (canFade && !P.fade && !P.autoStarted && !d.paused && Number.isFinite(d.duration) && d.duration > FADE_AUTO * 3
        && d.duration - d.currentTime <= FADE_AUTO && P.index < P.queue.length - 1) {
      P.autoStarted = true;
      startTrack(P.index + 1, { fade: FADE_AUTO, auto: true });
    }
  }
  function onEnded() {
    if (P.index < P.queue.length - 1) startTrack(P.index + 1, { auto: true });
    else { P.ended = true; updatePlayState(); updateTimes(); }
  }
  function fail(file, message, auto) {
    P.failStreak++;
    $("player").classList.remove("buffering");
    updatePlayState();
    setMessage(message);
    if (auto && P.index < P.queue.length - 1 && P.failStreak < P.queue.length) {
      const token = P.token;
      setTimeout(() => { if (P.open && token === P.token) startTrack(P.index + 1, { auto: true }); }, 900);
    }
  }
  function onError(d) {
    if (!P.open || !d.dataset.fid || d.getAttribute("src") === SILENT) return;
    const file = fileById(d.dataset.fid);
    if (!file) return;
    if (!d.dataset.retried) {
      // The link may have expired: get a fresh one and carry on from the same spot.
      d.dataset.retried = "1";
      const at = d.currentTime || 0, wasPlaying = !d.paused;
      urlCache.delete(file.storage_path);
      audioUrl(file).then((url) => {
        if (!P.open || d.dataset.fid !== file.id) return;
        d.src = url;
        try { d.currentTime = at; } catch { /* ignore */ }
        if (wasPlaying && d === activeDeck()) { const p = d.play(); if (p && p.catch) p.catch(() => {}); }
      }).catch(() => { if (d === activeDeck()) fail(file, "This song can't be played right now.", true); });
      return;
    }
    if (d === activeDeck()) {
      const e = d.error;
      fail(file, e && e.code === 4 ? "This audio format isn't supported by your browser. You can still download it." : "This song can't be played right now.", true);
    } else {
      clearDeck(d); // a preloaded song failed; it will be fetched again when its turn comes
    }
  }

  /* ---------- Controls ---------- */
  function toggle() {
    unlock();
    const d = activeDeck();
    if (!d.dataset.fid) { if (P.index >= 0) startTrack(P.index); return; }
    if (P.ended) { startTrack(P.index); return; }
    if (d.paused) {
      P.userPaused = false;
      setMessage("");
      const p = d.play();
      if (p && p.catch) p.catch(() => { setMessage("This song can't be played right now."); });
    } else {
      cancelFade(true);
      P.userPaused = true;
      d.pause();
    }
  }
  function next() { if (P.index < P.queue.length - 1) startTrack(P.index + 1, { fade: FADE_SKIP }); }
  function prev() {
    const d = activeDeck();
    if ((d.currentTime || 0) > 3 || P.index <= 0) { try { d.currentTime = 0; } catch { /* ignore */ } updateTimes(); return; }
    startTrack(P.index - 1, { fade: FADE_SKIP });
  }
  function seekBy(sec) {
    const d = activeDeck();
    if (!Number.isFinite(d.duration)) return;
    try { d.currentTime = clamp((d.currentTime || 0) + sec, 0, d.duration); } catch { /* ignore */ }
    updateTimes();
  }
  function setVolume(v) {
    P.master = clamp(v, 0, 1);
    if (P.master > 0) P.muted = false;
    try { localStorage.setItem("cloud-volume", String(P.master)); } catch { /* ignore */ }
    applyVolume();
  }
  function toggleMute() { P.muted = !P.muted; if (!P.muted && P.master === 0) P.master = 0.7; applyVolume(); }

  /* ---------- Full screen ---------- */
  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  function setImmersive(on) {
    if (P.immersive === on) return;
    P.immersive = on;
    const player = $("player");
    player.classList.toggle("immersive", on);
    player.classList.remove("idle");
    const b = $("p-full");
    b.innerHTML = icon(on ? "shrink" : "expand");
    b.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
    b.title = on ? "Exit full screen" : "Full screen";
    closeQueue();
    clearTimeout(P.idleTimer);
    if (on) {
      const req = player.requestFullscreen || player.webkitRequestFullscreen;
      if (req) {
        try { const r = req.call(player); if (r && r.then) r.then(() => { P.fsActive = true; }, () => { P.fsActive = false; }); else P.fsActive = true; }
        catch { P.fsActive = false; }
      }
      scheduleIdle();
    } else if (fsElement()) {
      P.fsActive = false;
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { const r = exit && exit.call(document); if (r && r.catch) r.catch(() => {}); } catch { /* ignore */ }
    }
  }
  function scheduleIdle() {
    clearTimeout(P.idleTimer);
    if (!P.immersive) return;
    P.idleTimer = setTimeout(() => { if (P.immersive && P.open && !activeDeck().paused) $("player").classList.add("idle"); }, 3200);
  }
  function wake() { if (!P.immersive) return; $("player").classList.remove("idle"); scheduleIdle(); }
  function onFullscreenChange() {
    if (!P.open) return;
    if (fsElement()) { P.fsActive = true; return; }
    if (P.fsActive && P.immersive) { P.fsActive = false; setImmersive(false); }
  }

  /* ---------- Queue panel ---------- */
  function openQueue() { const q = $("p-queue"); q.classList.add("open"); q.setAttribute("aria-hidden", "false"); $("p-queue-btn").setAttribute("aria-expanded", "true"); updateQueueUi(); }
  function closeQueue() { const q = $("p-queue"); q.classList.remove("open"); q.setAttribute("aria-hidden", "true"); $("p-queue-btn").setAttribute("aria-expanded", "false"); }

  /* ---------- Open / close ---------- */
  function openPlayer(file, list) {
    if (P.open) return;
    const queue = (list || []).slice();
    const idx = queue.findIndex((f) => f.id === file.id);
    if (idx < 0) return;
    unlock(); // must happen inside the tap that opened the player
    closeMenu();
    clearTimeout(P.closeTimer);
    P.queue = queue;
    P.opener = document.activeElement;
    P.open = true;
    P.failStreak = 0;
    P.index = idx;
    try { const v = parseFloat(localStorage.getItem("cloud-volume")); if (Number.isFinite(v)) P.master = clamp(v, 0, 1); } catch { /* ignore */ }
    const player = $("player");
    player.classList.remove("hidden", "closing", "playing", "buffering", "immersive", "idle");
    player.classList.toggle("no-volume", !canFade);
    $("p-art").classList.add("loading");
    $("p-art").querySelectorAll(".p-cover").forEach((i) => { i.classList.remove("on"); i.removeAttribute("src"); });
    player.querySelectorAll(".p-layer").forEach((l) => l.classList.remove("on"));
    P.immersive = false; P.fsActive = false;
    $("p-full").innerHTML = icon("expand");
    $("p-full").setAttribute("aria-label", "Full screen");
    closeQueue();
    renderQueue();
    document.documentElement.classList.add("no-scroll");
    player.focus({ preventScroll: true });
    applyVolume();
    startTrack(idx, { fade: 0 });
  }
  function closePlayer(immediate = false) {
    if (!P.open) return;
    P.open = false;
    P.token++;
    cancelFade(false);
    for (const d of P.decks) clearDeck(d);
    P.unlocked = false; // the next tap unlocks again
    P.ended = false;
    clearTimeout(P.idleTimer);
    if (fsElement()) { P.fsActive = false; const exit = document.exitFullscreen || document.webkitExitFullscreen; try { const r = exit && exit.call(document); if (r && r.catch) r.catch(() => {}); } catch { /* ignore */ } }
    P.immersive = false;
    if ("mediaSession" in navigator) { try { navigator.mediaSession.playbackState = "none"; navigator.mediaSession.metadata = null; } catch { /* ignore */ } }
    const player = $("player");
    const finish = () => {
      if (P.open) return;
      player.classList.add("hidden");
      player.classList.remove("closing", "playing", "immersive", "idle", "buffering");
      closeQueue();
      document.documentElement.classList.remove("no-scroll");
      const o = P.opener;
      P.opener = null;
      if (o && o.isConnected && typeof o.focus === "function") o.focus({ preventScroll: true });
    };
    if (immediate) { finish(); return; }
    player.classList.add("closing");
    P.closeTimer = setTimeout(finish, 280);
  }
  /** Forget everything (used on sign-out). */
  function reset() {
    closePlayer(true);
    for (const p of P.covers.values()) p.then((i) => { try { URL.revokeObjectURL(i.coverUrl); } catch { /* ignore */ } }, () => {});
    P.covers.clear();
    P.queue = []; P.index = -1;
  }

  /* ---------- Wiring (runs once) ---------- */
  function wire() {
    if (P.wired) return;
    P.wired = true;
    const player = $("player");
    $("p-close").addEventListener("click", () => closePlayer());
    $("p-play").addEventListener("click", toggle);
    $("p-next").addEventListener("click", next);
    $("p-prev").addEventListener("click", prev);
    $("p-full").addEventListener("click", () => setImmersive(!P.immersive));
    $("p-queue-btn").addEventListener("click", () => ($("p-queue").classList.contains("open") ? closeQueue() : openQueue()));
    $("p-queue-close").addEventListener("click", closeQueue);
    $("p-download").addEventListener("click", () => { const f = current(); if (!f) return; if (P.immersive) setImmersive(false); downloadFile(f); });
    $("p-share").addEventListener("click", () => { const f = current(); if (!f) return; if (P.immersive) setImmersive(false); openShare(f); });
    $("p-mute").addEventListener("click", toggleMute);
    $("p-vol").addEventListener("input", (e) => setVolume(Number(e.target.value)));

    const seek = $("p-seek");
    const startSeek = () => { P.seeking = true; };
    seek.addEventListener("pointerdown", startSeek);
    seek.addEventListener("touchstart", startSeek, { passive: true });
    seek.addEventListener("input", () => {
      P.seeking = true;
      const d = activeDeck(), dur = Number.isFinite(d.duration) ? d.duration : 0;
      const v = Number(seek.value) / 1000;
      seek.style.setProperty("--pct", `${v * 100}%`);
      $("p-cur").textContent = fmtTime(v * dur);
    });
    seek.addEventListener("change", () => {
      const d = activeDeck();
      if (Number.isFinite(d.duration) && d.duration > 0) {
        try { d.currentTime = (Number(seek.value) / 1000) * d.duration; } catch { /* ignore */ }
        if (P.ended) { P.ended = false; }
      }
      P.seeking = false;
      updateTimes();
    });
    const endSeek = () => { setTimeout(() => { P.seeking = false; }, 0); };
    seek.addEventListener("pointerup", endSeek);
    seek.addEventListener("pointercancel", endSeek);
    seek.addEventListener("touchend", endSeek, { passive: true });

    // Pointer tilt on the artwork (mouse only)
    const artCol = $("p-art-col");
    if (matchMedia("(hover: hover)").matches) {
      artCol.addEventListener("pointermove", (e) => {
        if (e.pointerType !== "mouse") return;
        const r = artCol.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
        artCol.style.setProperty("--rx", `${(-y * 7).toFixed(2)}deg`);
        artCol.style.setProperty("--ry", `${(x * 9).toFixed(2)}deg`);
      });
      artCol.addEventListener("pointerleave", () => { artCol.style.setProperty("--rx", "0deg"); artCol.style.setProperty("--ry", "0deg"); });
    }
    // Immersive: show controls on movement, tap the art to hide/show them
    player.addEventListener("pointermove", wake);
    player.addEventListener("pointerdown", wake);
    $("p-art-col").addEventListener("click", (e) => {
      if (!P.immersive || e.pointerType === "mouse" || (e.detail && matchMedia("(hover: hover)").matches)) return;
      player.classList.toggle("idle");
    });
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    // Close the queue when tapping outside of it
    player.addEventListener("pointerdown", (e) => {
      const q = $("p-queue");
      if (q.classList.contains("open") && !q.contains(e.target) && !$("p-queue-btn").contains(e.target)) closeQueue();
    });

    if ("mediaSession" in navigator) {
      const set = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* not supported */ } };
      set("play", () => { if (P.open) { const d = activeDeck(); if (d.paused) toggle(); } });
      set("pause", () => { if (P.open) { const d = activeDeck(); if (!d.paused) toggle(); } });
      set("previoustrack", () => { if (P.open) prev(); });
      set("nexttrack", () => { if (P.open) next(); });
      set("seekbackward", (d) => { if (P.open) seekBy(-((d && d.seekOffset) || 10)); });
      set("seekforward", (d) => { if (P.open) seekBy((d && d.seekOffset) || 10); });
      set("seekto", (d) => { if (P.open && d && Number.isFinite(d.seekTime)) { try { activeDeck().currentTime = d.seekTime; } catch { /* ignore */ } updateTimes(); } });
    }

    document.addEventListener("keydown", (e) => {
      if (!P.open || document.querySelector("dialog[open]")) return;
      const t = e.target, tag = t && t.tagName;
      const onRange = tag === "INPUT" && t.type === "range";
      if (e.key === "Escape") {
        e.preventDefault();
        if ($("p-queue").classList.contains("open")) closeQueue();
        else if (P.immersive) setImmersive(false);
        else closePlayer();
        return;
      }
      if (e.key === "Tab") {
        const f = [...player.querySelectorAll("button:not(:disabled), input:not(:disabled)")].filter((n) => !n.closest(".p-queue:not(.open)") && !n.closest(".no-volume .p-volume") && n.offsetParent !== null);
        if (!f.length) { e.preventDefault(); return; }
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === player)) { last.focus(); e.preventDefault(); }
        else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      wake();
      if (e.key === " " || e.key === "k" || e.key === "K") { e.preventDefault(); toggle(); }
      else if (e.key === "ArrowRight" && !onRange) { e.preventDefault(); if (e.shiftKey) next(); else seekBy(5); }
      else if (e.key === "ArrowLeft" && !onRange) { e.preventDefault(); if (e.shiftKey) prev(); else seekBy(-5); }
      else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !onRange && canFade) { e.preventDefault(); setVolume(P.master + (e.key === "ArrowUp" ? 0.05 : -0.05)); }
      else if (e.key === "m" || e.key === "M") { toggleMute(); }
      else if (e.key === "f" || e.key === "F") { setImmersive(!P.immersive); }
    });
    // Space on a focused button would otherwise "click" it again when the key comes back up.
    document.addEventListener("keyup", (e) => { if (P.open && e.key === " " && !document.querySelector("dialog[open]")) e.preventDefault(); });
  }

  return { wire, open: openPlayer, close: closePlayer, reset, isOpen: () => P.open };
})();
