import { showCard3d } from "./card3d.js";

const WS_URL = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;

const STORAGE_KEY = "banas-session";
const THEME_KEY = "banas-theme";
const NAME_KEY = "banas-player-name";
const BOTS_KEY = "banas-bot-count";
const SWAPPED_KEY = "banas-has-swapped";
const IS_TOUCH = "ontouchstart" in window || navigator.maxTouchPoints > 0;

/** @type {WebSocket | null} */
let ws = null;
/** @type {string | null} */
let playerId = null;
/** @type {string | null} Secret that proves this seat is ours when reconnecting. */
let playerToken = null;
/** @type {string | null} */
let roomCode = null;
/** @type {object | null} */
let state = null;
let isHost = false;
let selectedAiCount = 1;

/** @type {string | null} */
let selectedCardId = null;
/** @type {Record<string, string | null>} */
let assignments = { power: null, speed: null, intelligence: null };
let confirmingOrder = false;

let revealing = false;
let revealStep = 0;
let revealedRound = 0;
/** @type {object | null} Newer server state held back while results are being read. */
let pendingState = null;
/** True once this player has tapped to move on, so the next round may appear by itself. */
let readyToMoveOn = false;
/** True between tapping Play and the first deal, so solo games skip the waiting room. */
let soloStarting = false;

let attemptingReconnect = false;
let intentionalClose = false;
/** @type {ReturnType<typeof setTimeout> | null} */
let reconnectTimer = null;
/** @type {number} */
let reconnectAttempts = 0;
/** @type {ReturnType<typeof setInterval> | null} */
let heartbeatTimer = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let pingWatchdog = null;
/** @type {number} */
let awaitingPongSince = 0;
const MAX_RECONNECT_ATTEMPTS = 12;
const HEARTBEAT_MS = 12_000;
const PONG_TIMEOUT_MS = 4_000;

/**
 * A double tap must not land on whatever just appeared under the finger, so
 * taps are ignored for a moment after the view changes. Keyboard is unaffected.
 */
const TAP_GUARD_MS = 600;
let tapsBlockedUntil = 0;
function guardTaps() {
  tapsBlockedUntil = performance.now() + TAP_GUARD_MS;
}
document.getElementById("app").addEventListener("click", (e) => {
  if (e.detail === 0 || performance.now() >= tapsBlockedUntil) return;
  e.stopPropagation();
  e.preventDefault();
}, true);

function showScreen(name) {
  if (document.body.dataset.screen !== name) {
    window.scrollTo(0, 0);
    guardTaps();
  }
  document.querySelectorAll(".screen").forEach((el) => el.classList.remove("active"));
  document.getElementById(`screen-${name}`)?.classList.add("active");
  document.body.dataset.screen = name;
  document.getElementById("btn-exit").hidden = name === "lobby";
}

function getTheme() {
  const current = document.documentElement.getAttribute("data-theme");
  return current === "light" ? "light" : "dark";
}

function applyTheme(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore storage failures
  }
  syncThemeToggle();
}

function syncThemeToggle() {
  const theme = getTheme();
  document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.themeChoice === theme);
  });
}

let modalOpener = null;

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  modalOpener = document.activeElement;
  el.hidden = false;
  document.body.style.overflow = "hidden";
  for (const part of document.querySelectorAll("header, main, footer")) part.inert = true;
  el.querySelector(".modal-close")?.focus();
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (!el || el.hidden) return;
  el.hidden = true;
  if ([...document.querySelectorAll(".modal-backdrop")].some((m) => !m.hidden)) return;
  document.body.style.overflow = "";
  for (const part of document.querySelectorAll("header, main, footer")) part.inert = false;
  modalOpener?.focus?.();
}

function closeAllModals() {
  document.querySelectorAll(".modal-backdrop").forEach((m) => closeModal(m.id));
}

/** Everyone starts with a friendly name, so nobody has to type to play. */
let fallbackName = "";
function getPlayerName() {
  try {
    const saved = (localStorage.getItem(NAME_KEY) || "").trim();
    if (saved) return saved;
  } catch {
    // ignore storage failures
  }
  if (!fallbackName) {
    const words = ["Bouncy", "Sunny", "Brave", "Jolly", "Zippy", "Cosy", "Lucky", "Clever"];
    fallbackName = `${words[Math.floor(Math.random() * words.length)]} Bear`;
    setPlayerName(fallbackName);
  }
  return fallbackName;
}

function setPlayerName(name) {
  const cleaned = String(name || "").trim().slice(0, 20);
  if (!cleaned) return false;
  fallbackName = cleaned;
  try {
    localStorage.setItem(NAME_KEY, cleaned);
  } catch {
    // ignore storage failures
  }
  syncName();
  return true;
}

function syncName() {
  const name = getPlayerName();
  document.getElementById("settings-name").value = name;
  document.getElementById("lobby-name").textContent = name;
}

let toastTimer = null;
function toast(msg, type = "error") {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.textContent = "";
    el.className = "toast";
  }, 4000);
}

function announce(msg) {
  document.getElementById("announcer").textContent = msg;
}

function clearLocalGame() {
  clearSavedSession();
  playerId = null;
  playerToken = null;
  roomCode = null;
  state = null;
  isHost = false;
  selectedCardId = null;
  confirmingOrder = false;
  revealing = false;
  revealedRound = 0;
  pendingState = null;
  readyToMoveOn = false;
  soloStarting = false;
}

function resetLocalGame() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearLocalGame();
  attemptingReconnect = false;
  reconnectAttempts = 0;
  setConnectionBanner(false);
  showScreen("lobby");
}

function exitToLobby() {
  const playing = state && state.phase !== "lobby" && !(state.winnerId && !revealing);
  if (playing && !confirm("Leave this game?")) return;
  if (ws?.readyState === WebSocket.OPEN) send({ type: "leave" });
  resetLocalGame();
}

function saveSession() {
  if (playerId && roomCode && playerToken) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ playerId, roomCode, token: playerToken }));
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pingWatchdog) {
    clearTimeout(pingWatchdog);
    pingWatchdog = null;
  }
  awaitingPongSince = 0;
}

function markPongReceived() {
  awaitingPongSince = 0;
  if (pingWatchdog) {
    clearTimeout(pingWatchdog);
    pingWatchdog = null;
  }
}

function sendHeartbeatPing() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  awaitingPongSince = Date.now();
  try {
    ws.send(JSON.stringify({ type: "ping" }));
  } catch {
    forceReconnect("ping failed");
    return;
  }
  if (pingWatchdog) clearTimeout(pingWatchdog);
  pingWatchdog = setTimeout(() => {
    pingWatchdog = null;
    if (awaitingPongSince && Date.now() - awaitingPongSince >= PONG_TIMEOUT_MS) {
      forceReconnect("heartbeat timeout");
    }
  }, PONG_TIMEOUT_MS);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    sendHeartbeatPing();
  }, HEARTBEAT_MS);
}

function setConnectionBanner(visible, message = "Reconnecting…") {
  const el = document.getElementById("connection-banner");
  if (!el) return;
  el.hidden = !visible;
  if (visible) el.textContent = message;
}

function forceReconnect(_reason = "connection lost") {
  if (intentionalClose) return;
  stopHeartbeat();
  attemptingReconnect = false;
  setConnectionBanner(true, "Connection lost — reconnecting…");
  if (ws) {
    try {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
  if (playerId && roomCode) {
    toast("Connection lost — reconnecting…", "info");
    scheduleReconnect();
  }
}

function connect() {
  return new Promise((resolve, reject) => {
    if (ws) {
      intentionalClose = true;
      stopHeartbeat();
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
      intentionalClose = false;
    }

    ws = new WebSocket(WS_URL);
    let settled = false;
    ws.onopen = () => {
      reconnectAttempts = 0;
      startHeartbeat();
      setConnectionBanner(false);
      settled = true;
      resolve();
    };
    ws.onerror = () => {
      if (!settled) {
        settled = true;
        reject(new Error("Connection failed"));
      }
    };
    ws.onmessage = (ev) => handleMessage(JSON.parse(ev.data));
    ws.onclose = () => {
      stopHeartbeat();
      if (intentionalClose) return;
      if (attemptingReconnect) {
        // connect() succeeded but session resume may still be in flight —
        // the resume watchdog will retry. Still show status.
        setConnectionBanner(true, "Reconnecting…");
        return;
      }
      if (playerId && roomCode) {
        setConnectionBanner(true, "Connection lost — reconnecting…");
        toast("Connection lost — reconnecting…", "info");
        scheduleReconnect();
        return;
      }
      toast("Disconnected. Reconnecting when possible…", "info");
    };
  });
}

function scheduleReconnect() {
  if (reconnectTimer || intentionalClose) return;
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    failReconnectSilently();
    toast("Could not reconnect. Start a new game.", "error");
    return;
  }

  setConnectionBanner(true, "Reconnecting…");
  const delay = Math.min(1000 * 2 ** reconnectAttempts, 15000);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (intentionalClose) return;
    if (!playerId || !roomCode) {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        try {
          const session = JSON.parse(saved);
          playerId = session.playerId || null;
          roomCode = session.roomCode || null;
          playerToken = session.token || null;
        } catch {
          // ignore
        }
      }
    }
    if (!playerId || !roomCode) return;
    attemptingReconnect = true;
    try {
      await connect();
      send({ type: "reconnect", playerId, roomCode, token: playerToken });
      setTimeout(() => {
        if (attemptingReconnect) {
          attemptingReconnect = false;
          scheduleReconnect();
        }
      }, 4000);
    } catch {
      attemptingReconnect = false;
      scheduleReconnect();
    }
  }, delay);
}

function clearSavedSession() {
  localStorage.removeItem(STORAGE_KEY);
}

function failReconnectSilently() {
  attemptingReconnect = false;
  setConnectionBanner(false);
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearLocalGame();
  showScreen("lobby");
}

function send(data) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
    return true;
  }
  if (playerId && roomCode) {
    toast("Not connected — trying to reconnect…", "info");
    scheduleReconnect();
  } else {
    toast("Not connected to server");
  }
  return false;
}

function handleMessage(msg) {
  switch (msg.type) {
    case "pong":
      markPongReceived();
      break;
    case "joined":
    case "reconnected":
      attemptingReconnect = false;
      reconnectAttempts = 0;
      setConnectionBanner(false);
      markPongReceived();
      playerId = msg.playerId;
      playerToken = msg.token ?? playerToken;
      roomCode = msg.roomCode ?? msg.state?.roomCode ?? roomCode;
      if (msg.state) applyState(msg.state);
      saveSession();
      if (msg.type === "reconnected") toast("You're back in the game.", "info");
      break;
    case "reconnect-failed":
      failReconnectSilently();
      toast("That game has ended. Start a new one!", "info");
      break;
    case "state":
      markPongReceived();
      if (playerId && msg.states?.[playerId]) applyState(msg.states[playerId]);
      break;
    case "error":
      if (attemptingReconnect) {
        attemptingReconnect = false;
        scheduleReconnect();
        break;
      }
      soloStarting = false;
      toast(msg.message);
      if (msg.message === "Room not found.") $("room-code").select();
      if (state?.phase === "assigning") renderLockBar();
      if (state?.phase === "round-summary" && !revealing && !state.winnerId) renderRecapActions();
      break;
    case "left":
      break;
  }
}

const STATS = ["power", "speed", "intelligence"];
const STAT = {
  power: { name: "Power", icon: "⚡" },
  speed: { name: "Speed", icon: "💨" },
  intelligence: { name: "Intelligence", short: "Smarts", icon: "🧠" },
};
/** Fire > Metal > Earth > Water > Fire. Mirrors the server's trump rules. */
const FAMILY = {
  fire: { name: "Fire", icon: "🔥", beats: "metal", losesTo: "water" },
  metal: { name: "Metal", icon: "⚙️", beats: "earth", losesTo: "fire" },
  earth: { name: "Earth", icon: "🌱", beats: "water", losesTo: "metal" },
  water: { name: "Water", icon: "💧", beats: "fire", losesTo: "earth" },
  special: { name: "Special", icon: "⭐" },
};

const $ = (id) => document.getElementById(id);
const shortName = (card) => card.name.replace(/ Banas$/, "");
const playerById = (id) => state?.players.find((p) => p.id === id);
const nameOf = (id) => (id === playerId ? "You" : playerById(id)?.name ??
    state?.lastRoundResult?.challenges[0]?.plays.find((p) => p.playerId === id)?.playerName ?? "Player");
const listNames = (names) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/* ---------- Choosing screen ---------- */

function resetAssignments() {
  selectedCardId = null;
  confirmingOrder = false;
  if (state.myAssignment) {
    assignments = { ...state.myAssignment };
    return;
  }
  STATS.forEach((stat, i) => { assignments[stat] = state.myHand?.[i]?.id ?? null; });
}

function statOf(cardId) {
  return STATS.find((s) => assignments[s] === cardId);
}

function artHtml(card) {
  return `<div class="art" style="background-image:url('${card.image.replace(/\/([a-z]+)-banas\.jpg$/, "/top/$1.jpg")}')" role="presentation"></div>`;
}

function familyHtml(card) {
  const f = FAMILY[card.family];
  return `<div class="family family-${card.family}"><span aria-hidden="true">${f.icon}</span> ${f.name}</div>`;
}

function renderScores(containerId, scores) {
  const el = $(containerId);
  if (!el || !state) return;
  el.innerHTML = state.players
    .map((p) => {
      const offline = !p.connected && !p.isAi;
      const score = scores?.[p.id] ?? p.score;
      return `
      <div class="score-cell ${p.id === playerId ? "me" : ""} ${offline ? "offline" : ""}">
        <span class="score-name">${p.id === playerId ? "You" : escapeHtml(p.name)}</span>
        <span class="score-pts">${score}</span>
        ${offline ? '<span class="score-note">offline</span>' : ""}
      </div>`;
    })
    .join("");
}

function renderFamilyStrip() {
  const hand = state.myHand ?? [];
  const card = hand.find((c) => c.id === selectedCardId);
  const f = card && FAMILY[card.family];
  const strip = $("family-strip");
  const order = ["fire", "metal", "earth", "water", "fire"];
  strip.innerHTML = order
    .map((key, i) => {
      const lit = !f || (f.beats && (key === card.family || key === f.beats || key === f.losesTo));
      return `${i ? '<span class="gt" aria-hidden="true">›</span>' : ""}<span class="fam ${lit ? "" : "dim"}">${FAMILY[key].icon}${i < 4 ? ` ${FAMILY[key].name}` : ""}</span>`;
    })
    .join("");
  strip.setAttribute("aria-label", "Fire beats Metal, Metal beats Earth, Earth beats Water, Water beats Fire");

  $("family-hint").textContent = !f
    ? "› means beats. Otherwise bigger wins."
    : f.beats
      ? `${f.name} beats ${FAMILY[f.beats].name}, loses to ${FAMILY[f.losesTo].name}.`
      : "Special: no family. Bigger number wins.";

  // With 3-4 players only the next seat can knock you out.
  const seat = $("seat-hint");
  const n = state.players.length;
  seat.hidden = n < 3;
  if (n >= 3) {
    if (card?.family === "special") {
      seat.innerHTML = "<span>Specials can't be knocked out</span><span>or knock anyone out</span>";
      return;
    }
    const me = state.players.findIndex((p) => p.id === playerId);
    const next = state.players[(me + 1) % n].name;
    const prev = state.players[(me + n - 1) % n].name;
    seat.innerHTML = `<span>You can knock out <strong>${escapeHtml(prev)}</strong></span><span><strong>${escapeHtml(next)}</strong> can knock you out</span>`;
  }
}

function boardCardHtml(card, stat) {
  const selected = selectedCardId === card.id;
  const other = selectedCardId && !selected;
  const locked = !!state.myAssignment;
  const picked = other && state.myHand.find((c) => c.id === selectedCardId);
  const label = `${shortName(card)}, ${FAMILY[card.family].name} family, placed on ${STAT[stat].name}. ${STATS.map((s) => `${STAT[s].name} ${card[s]}`).join(", ")}.${other ? ` Swap with ${shortName(picked)}.` : ""}`;
  return `
    <div class="play-card card-3d ${selected ? "selected" : ""} ${other ? "swap-target" : ""} ${locked ? "locked" : ""}"
         role="button" tabindex="0" data-tilt data-fam="${card.family}" data-card-id="${card.id}" aria-pressed="${selected}" aria-disabled="${locked}"
         aria-label="${escapeHtml(label)}" ${IS_TOUCH || locked ? "" : 'draggable="true"'}>
      ${artHtml(card)}
      ${other ? `<div class="swap-badge">Swap here<br><strong>${STAT[stat].icon} ${picked[stat]}</strong></div>` : ""}
      <div class="play-name">${escapeHtml(shortName(card))}</div>
      ${familyHtml(card)}
      <div class="stat-list">
        ${STATS.map((s) => `<div class="stat-row ${s === stat ? "active" : ""}"><span>${STAT[s].icon}</span><strong>${card[s]}</strong></div>`).join("")}
      </div>
    </div>`;
}

function renderAssign() {
  $("header-title").textContent = `Round ${state.round}`;
  renderScores("scoreboard");
  renderFamilyStrip();

  const locked = !!state.myAssignment;
  const topScore = Math.max(...state.players.map((p) => p.score));
  $("assign-instruction").textContent = locked
    ? "Locked in!"
    : selectedCardId
      ? "Now tap another card to swap."
      : topScore >= 10
        ? "Match point! Tap two cards to swap."
        : "Tap two cards to swap their spots.";

  const focusedId = document.activeElement?.dataset?.cardId;
  $("board").innerHTML = STATS.map((stat) => {
    const card = state.myHand?.find((c) => c.id === assignments[stat]);
    if (!card) return "";
    return `
      <div class="column">
        <h3><span aria-hidden="true">${STAT[stat].icon}</span> ${STAT[stat].name}</h3>
        ${boardCardHtml(card, stat)}
        <button type="button" class="view-card" data-view-card="${card.id}" aria-label="See the full ${escapeHtml(card.name)} card">🔍 See card</button>
      </div>`;
  }).join("");
  if (focusedId) document.querySelector(`.play-card[data-card-id="${focusedId}"]`)?.focus();
  $("board").classList.toggle("coach", !locked && !selectedCardId && !hasSwapped());
  renderLockBar();
}

function renderLockBar() {
  const btn = $("btn-submit");
  const locked = !!state.myAssignment;
  const offline = state.players.filter((p) => !p.isAi && !p.connected).map((p) => p.name);
  btn.disabled = locked;
  btn.textContent = locked ? "Locked in ✓" : confirmingOrder ? "Yes, keep this order" : "Lock in";
  $("submit-status").textContent = offline.length
    ? `Waiting for ${listNames(offline)} to reconnect…`
    : confirmingOrder
      ? selectedCardId
        ? "You picked a card but didn't swap it."
        : "You haven't swapped any cards. Happy with these spots?"
      : locked
        ? `Waiting for ${listNames(state.players.filter((p) => !state.readyIds.includes(p.id)).map((p) => p.name)) || "the results"}…`
        : `${state.submittedCount} of ${state.totalPlayers} players ready`;
}

function hasSwapped() {
  try { return localStorage.getItem(SWAPPED_KEY) === "1"; } catch { return true; }
}

function rememberSwapped() {
  try { localStorage.setItem(SWAPPED_KEY, "1"); } catch { /* ignore */ }
}

function swapCards(a, b) {
  const sa = statOf(a);
  const sb = statOf(b);
  if (!sa || !sb || a === b) return;
  assignments[sa] = b;
  assignments[sb] = a;
  selectedCardId = null;
  confirmingOrder = false;
  rememberSwapped();
  renderAssign();
  const card = (id) => state.myHand.find((c) => c.id === id);
  announce(`${shortName(card(a))} is now on ${STAT[sb].name}, ${shortName(card(b))} on ${STAT[sa].name}.`);
}

function pickCard(cardId) {
  if (state?.phase !== "assigning" || state.myAssignment) return;
  if (selectedCardId && selectedCardId !== cardId) return swapCards(selectedCardId, cardId);
  selectedCardId = selectedCardId === cardId ? null : cardId;
  confirmingOrder = false;
  renderAssign();
}

function initBoard() {
  const board = $("board");
  board.addEventListener("click", (e) => {
    const view = e.target.closest("[data-view-card]");
    if (view) return showCard(view.dataset.viewCard);
    const card = e.target.closest(".play-card");
    if (card) pickCard(card.dataset.cardId);
  });
  board.addEventListener("keydown", (e) => {
    const card = e.target.closest(".play-card");
    if (!card || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    pickCard(card.dataset.cardId);
  });
  board.addEventListener("dragstart", (e) => {
    const card = e.target.closest(".play-card");
    if (!card || state?.myAssignment) return;
    e.dataTransfer.setData("text/plain", card.dataset.cardId);
    e.dataTransfer.effectAllowed = "move";
  });
  board.addEventListener("dragover", (e) => {
    if (e.target.closest(".play-card")) e.preventDefault();
  });
  board.addEventListener("drop", (e) => {
    const target = e.target.closest(".play-card");
    if (!target || state?.phase !== "assigning" || state.myAssignment) return;
    e.preventDefault();
    swapCards(e.dataTransfer.getData("text/plain"), target.dataset.cardId);
  });
}

function showCard(cardId) {
  const card = state?.myHand?.find((c) => c.id === cardId);
  if (!card) return;
  $("card-modal-img").src = card.image;
  $("card-modal-img").alt = `${card.name}: ${card.flavor}`;
  $("card-title").textContent = card.name;
  $("card-modal-3d").dataset.fam = card.family;
  openModal("card-modal");
  showCard3d($("card-modal-3d"), card.image);
}

/* ---------- 3D cards: lean toward the finger or mouse ---------- */

const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");
let tilted = null;

function resetTilt(el) {
  for (const v of ["--rx", "--ry", "--mx", "--my"]) el?.style.removeProperty(v);
  el?.classList.remove("tilting");
  if (tilted === el) tilted = null;
}

function tiltCard(e) {
  const card = e.target.closest?.("[data-tilt]");
  if (tilted && tilted !== card) resetTilt(tilted);
  if (!card || REDUCED_MOTION.matches) return;
  // Measure the flat parent: the card's own box changes as it leans.
  const box = card.parentElement.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
  const y = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
  const max = 15;
  card.style.setProperty("--ry", `${((x - 0.5) * 2 * max).toFixed(1)}deg`);
  card.style.setProperty("--rx", `${((0.5 - y) * 2 * max).toFixed(1)}deg`);
  card.style.setProperty("--mx", `${(x * 100).toFixed(0)}%`);
  card.style.setProperty("--my", `${(y * 100).toFixed(0)}%`);
  card.classList.add("tilting");
  tilted = card;
}

document.addEventListener("pointerdown", tiltCard);
document.addEventListener("pointermove", tiltCard);
document.addEventListener("pointercancel", () => resetTilt(tilted));
document.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") resetTilt(tilted); });
document.documentElement.addEventListener("pointerleave", () => resetTilt(tilted));

/* ---------- Reveal: one challenge at a time, moved on by the player ---------- */

function startReveal() {
  readyToMoveOn = false;
  revealing = true;
  revealStep = 0;
  revealedRound = state.round;
  renderReveal();
}

/** Scores as they stood after the first `count` challenges, so nothing is spoiled. */
function scoresAfterSteps(count) {
  const { challenges, scoresAfter } = state.lastRoundResult;
  const scores = { ...scoresAfter };
  for (const ch of challenges.slice(count)) if (ch.winnerId) scores[ch.winnerId] -= 1;
  return scores;
}

function seatOrder(plays) {
  const order = new Map(state.players.map((p, i) => [p.id, i]));
  return [...plays].sort((a, b) => (order.get(a.playerId) ?? 0) - (order.get(b.playerId) ?? 0));
}

/** Who knocked this play out: the next seat round the table. */
function knockedOutBy(ch, play) {
  if (!ch.eliminated?.includes(play.playerId)) return null;
  const seats = seatOrder(ch.plays);
  return seats[(seats.findIndex((p) => p.playerId === play.playerId) + 1) % seats.length];
}

function outcomeTitle(ch) {
  if (!ch.winnerId) return "No point this time";
  const wonGame = ch.winnerId === state.winnerId && ch === state.lastRoundResult.challenges.at(-1);
  if (ch.winnerId === playerId) return wonGame ? "You win the point and the game!" : "You win the point!";
  return `${nameOf(ch.winnerId)} wins the point${wonGame ? " and the game" : ""}`;
}

/** Says why in one line, always naming whoever caused a surprising result. */
function outcomeReason(ch) {
  const alive = ch.plays.filter((p) => !ch.eliminated?.includes(p.playerId));
  if (!alive.length) return "Everyone got knocked out.";
  const value = (p) => p.card[ch.stat];
  const family = (p) => FAMILY[p.card.family].name;
  const whose = (p) => (p.playerId === playerId ? "Your" : `${nameOf(p.playerId)}'s`);
  const ranked = [...alive].sort((a, b) => value(b) - value(a));
  const best = ranked[0];

  if (ch.plays.length === 2) {
    const other = ch.plays.find((p) => p !== best);
    if (alive.length === 1) return `${family(best)} beats ${family(other)}! Numbers don't matter.`;
    if (!ch.winnerId) return `It's a tie: ${value(best)} and ${value(best)}.`;
    const special = ch.plays.find((p) => p.card.family === "special");
    return `${special ? `${shortName(special.card)} is Special, so numbers decide: ` : "Bigger number: "}${value(best)} beats ${value(ranked[1])}.`;
  }

  // Explain the knockout that mattered: yours, or a number that would have won.
  const out = ch.plays
    .filter((p) => ch.eliminated?.includes(p.playerId))
    .filter((p) => p.playerId === playerId || value(p) >= value(best))
    .sort((a, b) => (b.playerId === playerId) - (a.playerId === playerId) || value(b) - value(a))[0];
  const end = ch.winnerId ? `${value(best)} wins.` : `${value(best)} ties with ${value(best)}.`;
  if (out) {
    const by = knockedOutBy(ch, out);
    return `${whose(by)} ${family(by)} knocked out ${out.playerId === playerId ? "your" : whose(out)} ${value(out)}. ${end}`;
  }
  return ch.winnerId ? (ranked[1] ? `Biggest number: ${value(best)} beats ${value(ranked[1])}.` : "Last one standing!") : `It's a tie: ${value(best)} and ${value(best)}.`;
}

function playHtml(ch, play, i) {
  const by = knockedOutBy(ch, play);
  const won = play.playerId === ch.winnerId;
  return `
    <div class="reveal-play ${won ? "won" : ""} ${by ? "out" : ""}" style="--i:${i}">
      <div class="reveal-name">${escapeHtml(nameOf(play.playerId))}</div>
      <div class="reveal-card card-3d" data-fam="${play.card.family}">
        ${artHtml(play.card)}
        <div class="play-name">${escapeHtml(shortName(play.card))}</div>
        ${familyHtml(play.card)}
        <div class="reveal-value">${play.card[ch.stat]}</div>
      </div>
      <div class="reveal-tag">${won ? "🏆 +1" : by ? `✕ Out<br><small>${FAMILY[by.card.family].icon} by ${escapeHtml(by.playerId === playerId ? "you" : nameOf(by.playerId))}</small>` : ""}</div>
    </div>`;
}

function renderReveal() {
  const { challenges } = state.lastRoundResult;
  const ch = challenges[revealStep];
  const last = revealStep === challenges.length - 1;
  $("header-title").textContent = `Round ${state.round}`;
  $("reveal").hidden = false;
  $("recap").hidden = true;
  // The point lands after the cards have turned over, so the score doesn't spoil it.
  const showStep = revealStep;
  const showPoint = () => {
    if (revealing && revealStep === showStep) renderScores("scoreboard-results", scoresAfterSteps(showStep + 1));
  };
  renderScores("scoreboard-results", scoresAfterSteps(showStep));
  if (REDUCED_MOTION.matches) showPoint();
  else setTimeout(showPoint, 800);
  $("reveal-title").innerHTML = `<span aria-hidden="true">${STAT[ch.stat].icon}</span> ${STAT[ch.stat].name} <small>${revealStep + 1} of ${challenges.length}</small>`;
  $("reveal-plays").innerHTML = seatOrder(ch.plays).map((p, i) => playHtml(ch, p, i)).join("");
  $("reveal-plays").dataset.count = ch.plays.length;
  $("reveal-outcome").className = `reveal-outcome ${ch.winnerId === playerId ? "mine" : ""}`;
  $("reveal-outcome").innerHTML = `<strong>${escapeHtml(outcomeTitle(ch))}</strong><span>${escapeHtml(outcomeReason(ch))}</span>`;
  labelRevealButton();
  $("btn-reveal-skip").hidden = last;
  guardTaps();
  showScreen("results");
}

/** After watching every challenge there's nothing left to recap, so go straight on. */
function labelRevealButton() {
  const { challenges } = state.lastRoundResult;
  const upcoming = challenges[revealStep + 1];
  $("btn-reveal-next").textContent = upcoming
    ? `Next: ${STAT[upcoming.stat].name}`
    : state.winnerId ? "Final scores" : isHost || pendingState ? "Next round →" : "I'm ready →";
}

function nextReveal() {
  if (revealStep < state.lastRoundResult.challenges.length - 1) {
    revealStep += 1;
    renderReveal();
    return;
  }
  revealing = false;
  if (state.winnerId) renderFinished();
  else if (pendingState) applyPending();
  else {
    readyToMoveOn = true;
    renderRecap();
    if (isHost) send({ type: "next-round" });
  }
}

function skipReveal() {
  // The deciding point is the best moment of the game: jump to it, not past it.
  if (state.winnerId) {
    revealStep = state.lastRoundResult.challenges.length - 1;
    renderReveal();
    return;
  }
  revealing = false;
  renderRecap();
}

/** Moves on to whatever the server did while this player was still looking. */
function applyPending() {
  const next = pendingState;
  pendingState = null;
  revealing = false;
  readyToMoveOn = true;
  if (next) applyState(next);
}

function renderRecap() {
  const { challenges } = state.lastRoundResult;
  const mine = challenges.filter((c) => c.winnerId === playerId).length;
  $("header-title").textContent = `Round ${state.round}`;
  $("reveal").hidden = true;
  $("recap").hidden = false;
  renderScores("scoreboard-results");
  $("results-title").textContent =
    mine === 0 ? "No points this round" : `You won ${mine} point${mine > 1 ? "s" : ""}!`;
  $("challenge-results").innerHTML = challenges
    .map((ch) => `
      <details data-recap class="recap-row ${ch.winnerId === playerId ? "mine" : ""}">
        <summary>
          <span class="recap-stat">${STAT[ch.stat].icon} ${STAT[ch.stat].name}</span>
          <span class="recap-winner">${ch.winnerId ? `🏆 ${escapeHtml(nameOf(ch.winnerId))}` : "No point"}</span>
          <span class="recap-reason">${escapeHtml(outcomeReason(ch))}</span>
        </summary>
        <div class="reveal-plays still" data-count="${ch.plays.length}">${seatOrder(ch.plays).map((p, i) => playHtml(ch, p, i)).join("")}</div>
      </details>`)
    .join("");
  // Opening the cards means still reading, so stay here until the next tap.
  $("challenge-results").querySelectorAll("[data-recap]").forEach((row) => {
    row.addEventListener("toggle", () => { if (row.open) readyToMoveOn = false; });
  });
  renderRecapActions();
  guardTaps();
  showScreen("results");
}

function hostName() {
  return state.players.find((p) => p.isHost)?.name ?? "the host";
}

function renderRecapActions() {
  const next = $("btn-next");
  const canGo = isHost || !!pendingState;
  next.disabled = false;
  next.hidden = !canGo;
  next.textContent = pendingState ? "Next round is ready →" : "Next round →";
  $("results-wait").hidden = canGo;
  $("results-wait").textContent = `Waiting for ${hostName()} to start the next round…`;
}

/* ---------- Finish ---------- */

function renderFinished() {
  const ranked = [...state.players].sort((a, b) => b.score - a.score);
  const winner = playerById(state.winnerId);
  const won = state.winnerId === playerId;
  const me = playerById(playerId);
  const plays = state.lastRoundResult?.challenges.findLast((c) => c.winnerId === state.winnerId)?.plays;
  const card = plays?.find((p) => p.playerId === state.winnerId)?.card;

  $("header-title").textContent = "Game over";
  $("winner-art").innerHTML = card ? artHtml(card) : "";
  $("winner-text").textContent = won ? "You win!" : `${winner?.name ?? "Someone"} wins!`;
  const n = me?.score ?? 0;
  $("winner-sub").textContent = won
    ? "First to 11. Well played!"
    : n >= 8 ? `So close! You got ${n} points.` : `Good game! You got ${n} point${n === 1 ? "" : "s"}.`;
  $("final-ranking").innerHTML = ranked
    .map((p) => `<li class="${p.id === playerId ? "me" : ""}"><span>${1 + ranked.filter((q) => q.score > p.score).length}</span><span>${p.isAi ? "🤖 " : ""}${escapeHtml(p.id === playerId ? "You" : p.name)}</span><strong>${p.score}</strong></li>`)
    .join("");
  $("confetti").innerHTML = won ? Array.from({ length: 26 }, (_, i) => `<i style="--x:${(i * 37) % 100}%;--d:${(i % 9) * 0.18}s;--c:${i % 5}"></i>`).join("") : "";

  const canGo = isHost || !!pendingState;
  const alone = state.players.length < 2;
  $("btn-play-again").hidden = !canGo;
  $("btn-play-again").textContent = pendingState ? "Join the rematch" : alone ? "Back to the room" : "Play again";
  $("finished-wait").hidden = canGo;
  $("finished-wait").textContent = `Waiting for ${hostName()} to start a rematch…`;
  showScreen("finished");
}

/* ---------- Waiting room ---------- */

function renderWaiting() {
  $("display-room-code").textContent = state.roomCode;
  $("player-list").innerHTML = state.players
    .map((p) => `
    <li class="${p.connected || p.isAi ? "" : "offline"}">
      <span>${p.isAi ? "🤖 " : ""}${escapeHtml(p.name)}${p.id === playerId ? " (you)" : ""}</span>
      ${p.isHost ? '<span class="host-badge">Host</span>' : ""}
    </li>`)
    .join("");

  const seatsLeft = 4 - state.players.length;
  $("waiting-hint").textContent =
    seatsLeft > 0 ? `Room for ${seatsLeft} more` : "The room is full";
  $("host-controls").hidden = !isHost;
  $("host-wait-msg").hidden = isHost;
  $("host-wait-msg").textContent = `Waiting for ${hostName()} to start…`;
  $("btn-start").disabled = state.players.length < 2;
  $("btn-start").textContent = state.players.length < 2 ? "Waiting for one more player" : "Start game";
  $("btn-add-ai").hidden = seatsLeft <= 0;
}

/* ---------- State from the server ---------- */

function applyState(s) {
  // Never pull the table away from someone who is still reading the results.
  const sameRound = s.round === state?.round && s.phase === "round-summary";
  const reading =
    revealing ||
    (document.body.dataset.screen === "results" && state?.phase === "round-summary" && !readyToMoveOn);
  if (reading && !sameRound && s.phase !== "resolving") {
    pendingState = s;
    if (revealing) labelRevealButton();
    else renderRecapActions();
    return;
  }
  pendingState = null;

  const prev = state;
  state = s;
  isHost = playerById(playerId)?.isHost ?? false;

  if (prev?.roomCode === s.roomCode && s.players.length > 1) {
    const left = prev.players.filter((p) => !s.players.some((q) => q.id === p.id)).map((p) => p.name);
    if (left.length) toast(`${listNames(left)} left the game.`, "info");
  }

  switch (s.phase) {
    case "lobby":
      revealedRound = 0;
      if (soloStarting) return;
      renderWaiting();
      showScreen("waiting");
      if (prev && prev.phase !== "lobby" && prev.roomCode === s.roomCode) {
        toast("Everyone else left. Invite someone or add a bot.", "info");
      }
      break;
    case "assigning":
      soloStarting = false;
      if (
        !prev || prev.phase !== "assigning" || prev.round !== s.round ||
        prev.myHand?.some((c, i) => c.id !== s.myHand?.[i]?.id) || (!prev.myAssignment && s.myAssignment)
      ) {
        resetAssignments();
        renderAssign();
        showScreen("assign");
      } else {
        renderScores("scoreboard");
        renderLockBar();
      }
      break;
    case "resolving":
      break;
    case "round-summary":
    case "finished": {
      const watchedLive = prev?.phase === "assigning" || prev?.phase === "resolving";
      if (watchedLive && revealedRound !== s.round) startReveal();
      else if (revealing) renderScores("scoreboard-results", scoresAfterSteps(revealStep + 1));
      else if (s.winnerId) renderFinished();
      else if (prev?.phase === "round-summary" && !$("recap").hidden) {
        renderScores("scoreboard-results");
        renderRecapActions();
      } else renderRecap();
      break;
    }
  }
}

/* ---------- Controls ---------- */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function ensureConnected() {
  if (!ws || ws.readyState !== WebSocket.OPEN) await connect();
}

async function enterGame(message) {
  try {
    await ensureConnected();
    send(message);
  } catch {
    soloStarting = false;
    toast("Can't reach the game. Check your internet and try again.");
  }
}

function setBotCount(n) {
  selectedAiCount = n;
  document.querySelectorAll(".ai-count-btn").forEach((b) => {
    const on = Number(b.dataset.count) === n;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  try { localStorage.setItem(BOTS_KEY, String(n)); } catch { /* ignore */ }
}

document.querySelectorAll(".ai-count-btn").forEach((btn) => {
  btn.addEventListener("click", () => setBotCount(Number(btn.dataset.count)));
});

$("btn-vs-ai").addEventListener("click", () => {
  if (soloStarting) return;
  soloStarting = true;
  enterGame({ type: "create-vs-ai", playerName: getPlayerName(), aiCount: selectedAiCount });
});

$("btn-create").addEventListener("click", () => enterGame({ type: "create", playerName: getPlayerName() }));

$("join-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("room-code").value.trim().toUpperCase();
  if (code.length !== 4) return toast("The room code has 4 letters or numbers.");
  enterGame({ type: "join", playerName: getPlayerName(), roomCode: code });
});

$("btn-invite").addEventListener("click", async () => {
  const url = `${location.origin}/?room=${roomCode}`;
  try {
    if (navigator.share && IS_TOUCH) await navigator.share({ title: "Banas Cards", text: `Play Banas Cards with me! Room ${roomCode}`, url });
    else {
      await navigator.clipboard.writeText(url);
      toast("Invite link copied!", "info");
    }
  } catch (err) {
    if (err?.name !== "AbortError") toast(`Tell your friends the code: ${roomCode}`, "info");
  }
});

$("btn-add-ai").addEventListener("click", () => send({ type: "add-ai", aiCount: 1 }));
$("btn-start").addEventListener("click", () => send({ type: "start" }));

$("btn-submit").addEventListener("click", () => {
  if (state?.phase !== "assigning" || state.myAssignment) return;
  // Ask when a swap is half done, and once when a new player hasn't swapped at all.
  if ((selectedCardId || !hasSwapped()) && !confirmingOrder) {
    confirmingOrder = true;
    guardTaps();
    renderLockBar();
    return;
  }
  rememberSwapped();
  selectedCardId = null;
  const btn = $("btn-submit");
  btn.disabled = true;
  btn.textContent = "Locking in…";
  if (!send({ type: "assign", assignment: { ...assignments } })) renderLockBar();
});

$("btn-reveal-next").addEventListener("click", nextReveal);
$("btn-reveal-skip").addEventListener("click", skipReveal);

$("btn-next").addEventListener("click", () => {
  if (pendingState) return applyPending();
  $("btn-next").disabled = true;
  readyToMoveOn = true;
  if (!send({ type: "next-round" })) $("btn-next").disabled = false;
});

$("btn-play-again").addEventListener("click", () => {
  if (pendingState) return applyPending();
  send({ type: "play-again" });
});

$("btn-exit").addEventListener("click", exitToLobby);

function tryResumeWhenOnline() {
  if (intentionalClose) return;
  if (!(playerId && roomCode)) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (!saved?.playerId || !saved?.roomCode) return;
      playerId = saved.playerId;
      roomCode = saved.roomCode;
      playerToken = saved.token;
    } catch {
      return;
    }
  }

  // Mobile often leaves a zombie OPEN socket after backgrounding. Probe it.
  if (ws?.readyState === WebSocket.OPEN) {
    sendHeartbeatPing();
    return;
  }

  scheduleReconnect();
}

window.addEventListener("online", tryResumeWhenOnline);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") tryResumeWhenOnline();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) tryResumeWhenOnline();
});
window.addEventListener("focus", () => {
  tryResumeWhenOnline();
});

syncThemeToggle();
syncName();

$("btn-settings").addEventListener("click", () => openModal("settings-modal"));
$("btn-edit-name").addEventListener("click", () => {
  openModal("settings-modal");
  $("settings-name").select();
});
$("btn-rules").addEventListener("click", () => openModal("rules-modal"));
$("btn-rules-lobby").addEventListener("click", () => openModal("rules-modal"));

$("settings-name").addEventListener("change", (e) => setPlayerName(e.target.value));
$("name-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!setPlayerName($("settings-name").value)) return toast("Type a name first");
  closeModal("settings-modal");
  toast("Name saved", "info");
});

document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
});

document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) closeModal(backdrop.id);
  });
});

document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
  btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAllModals();
});


(async () => {
  initBoard();
  let bots = 1;
  try { bots = Number(localStorage.getItem(BOTS_KEY)) || 1; } catch { /* ignore */ }
  setBotCount(Math.min(3, Math.max(1, bots)));

  const invited = new URLSearchParams(location.search).get("room");
  if (invited) {
    $("room-code").value = invited.slice(0, 4).toUpperCase();
    history.replaceState(null, "", "/");
    toast("Tap Join to enter the room.", "info");
  }

  let session = null;
  try {
    session = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
  } catch {
    // ignore a damaged session
  }
  if (!session?.playerId || !session.roomCode || !session.token) return clearSavedSession();

  attemptingReconnect = true;
  playerId = session.playerId;
  roomCode = session.roomCode;
  playerToken = session.token;
  try {
    await connect();
    send({ type: "reconnect", playerId, roomCode, token: playerToken });
    setTimeout(() => {
      if (attemptingReconnect) {
        attemptingReconnect = false;
        scheduleReconnect();
      }
    }, 4000);
  } catch {
    attemptingReconnect = false;
    scheduleReconnect();
  }
})();
