import { randomBytes } from "node:crypto";
import type { WebSocket } from "ws";
import { computeAssignment, nextAiName } from "./ai.js";
import {
  checkWinner,
  createInitialGameState,
  resolveRound,
  startNewRound,
  validateAssignment,
} from "./engine.js";
import type {
  CardAssignment,
  ClientGameState,
  GameState,
  Player,
} from "./types.js";
import { MAX_PLAYERS, MIN_PLAYERS } from "./types.js";

interface Room {
  state: GameState;
  sockets: Map<string, WebSocket>;
  /** Secret per seat. Player ids are visible to the table, so they can't prove identity. */
  tokens: Map<string, string>;
  playerOrder: string[];
  aiTimers: ReturnType<typeof setTimeout>[];
  /** Delay room teardown so a reconnecting client can reclaim the seat. */
  emptyRoomTimer: ReturnType<typeof setTimeout> | null;
  /** Per-player timers that keep 3–4 player games moving after a drop. */
  disconnectTimers: Map<string, ReturnType<typeof setTimeout>>;
}

const rooms = new Map<string, Room>();
/** Keep empty rooms in memory briefly so a drop can resume without persistence. */
const EMPTY_ROOM_GRACE_MS = 2 * 60 * 1000;
/** Transfer host if they stay offline this long (covers mobile blips). */
const HOST_TRANSFER_MS = Number(process.env.BANAS_HOST_TRANSFER_MS) || 12_000;
/** Auto-play a disconnected seat so rounds don't freeze at e.g. 2/3 ready. */
const DISCONNECT_AUTOPLAY_MS = Number(process.env.BANAS_DISCONNECT_AUTOPLAY_MS) || 25_000;

function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  if (rooms.has(code)) return generateRoomCode();
  return code;
}

function generatePlayerId(): string {
  return randomBytes(8).toString("hex");
}

const MAX_NAME_LENGTH = 20;

function cleanName(name: unknown, fallback: string): string {
  if (typeof name !== "string") return fallback;
  return name.trim().slice(0, MAX_NAME_LENGTH) || fallback;
}

function cleanCount(count: unknown): number {
  const n = Math.floor(Number(count));
  return Number.isFinite(n) ? n : 1;
}

function issueToken(room: Room, playerId: string): string {
  const token = randomBytes(16).toString("hex");
  room.tokens.set(playerId, token);
  return token;
}

function createAiPlayer(): Player {
  return {
    id: generatePlayerId(),
    name: nextAiName(),
    score: 0,
    connected: true,
    isHost: false,
    isAi: true,
  };
}

function clearAiTimers(room: Room): void {
  for (const t of room.aiTimers) clearTimeout(t);
  room.aiTimers = [];
}

function clearDisconnectTimer(room: Room, playerId: string): void {
  const timer = room.disconnectTimers.get(playerId);
  if (timer) {
    clearTimeout(timer);
    room.disconnectTimers.delete(playerId);
  }
}

function clearAllDisconnectTimers(room: Room): void {
  for (const timer of room.disconnectTimers.values()) clearTimeout(timer);
  room.disconnectTimers.clear();
}

function transferHostIfNeeded(room: Room, preferPlayerId?: string): boolean {
  const host = room.state.players.find((p) => p.isHost && !p.isAi);
  if (host?.connected) return false;

  const humans = room.state.players.filter((p) => !p.isAi);
  const preferred = preferPlayerId
    ? humans.find((p) => p.id === preferPlayerId && p.connected)
    : undefined;
  const nextHost =
    preferred ??
    humans.find((p) => p.connected) ??
    humans.find((p) => p.id !== host?.id) ??
    humans[0];

  if (!nextHost || nextHost.id === host?.id) return false;

  for (const p of room.state.players) p.isHost = p.id === nextHost.id;
  return true;
}

function autoPlayDisconnectedPlayer(room: Room, playerId: string): void {
  if (room.state.phase !== "assigning") return;
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player || player.isAi || player.connected) return;

  const hand = room.state.hands.find((h) => h.playerId === playerId);
  if (!hand || hand.assignment) return;

  applyAssignment(room, playerId, computeAssignment(hand.cards));
}

function canStartGame(state: GameState): boolean {
  return state.players.length >= MIN_PLAYERS;
}

export function toClientState(
  state: GameState,
  playerId: string
): ClientGameState {
  const hand = state.hands.find((h) => h.playerId === playerId);
  const submittedCount = state.hands.filter((h) => h.assignment !== null).length;

  return {
    roomCode: state.roomCode,
    phase: state.phase,
    players: state.players,
    myHand: hand?.cards ?? null,
    myAssignment: hand?.assignment ?? null,
    round: state.round,
    lastRoundResult: state.lastRoundResult,
    winnerId: state.winnerId,
    submittedCount,
    readyIds: state.hands.filter((h) => h.assignment !== null).map((h) => h.playerId),
    totalPlayers: state.players.length,
  };
}

/** Each player only ever receives their own view; hands must stay private. */
function broadcast(room: Room): void {
  for (const [pid, ws] of room.sockets) {
    if (ws.readyState !== ws.OPEN) continue;
    ws.send(
      JSON.stringify({ type: "state", states: { [pid]: toClientState(room.state, pid) } })
    );
  }
}

function getRoomByPlayer(playerId: string): Room | undefined {
  for (const room of rooms.values()) {
    if (room.state.players.some((p) => p.id === playerId && !p.isAi)) {
      return room;
    }
  }
  return undefined;
}

/**
 * Ensure this live WebSocket is the one registered for the player.
 * Recovers from reconnect races where a stale close wiped the map entry.
 */
export function bindPlayerSocket(playerId: string, ws: WebSocket): boolean {
  const room = getRoomByPlayer(playerId);
  if (!room) return false;
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player || player.isAi) return false;

  cancelEmptyRoomTimer(room);
  clearPlayerDisconnectTimers(room, playerId);
  player.connected = true;
  if (room.sockets.get(playerId) !== ws) {
    room.sockets.set(playerId, ws);
  }
  return true;
}

function cancelEmptyRoomTimer(room: Room): void {
  if (room.emptyRoomTimer) {
    clearTimeout(room.emptyRoomTimer);
    room.emptyRoomTimer = null;
  }
}

function destroyRoom(room: Room): void {
  clearAiTimers(room);
  clearAllDisconnectTimers(room);
  cancelEmptyRoomTimer(room);
  rooms.delete(room.state.roomCode);
}

function scheduleDisconnectRecovery(room: Room, playerId: string): void {
  clearPlayerDisconnectTimers(room, playerId);

  const hostTimer = setTimeout(() => {
    room.disconnectTimers.delete(`${playerId}:host`);
    const player = room.state.players.find((p) => p.id === playerId);
    if (!player || player.connected || player.isAi) return;
    if (!player.isHost) return;
    if (transferHostIfNeeded(room)) broadcast(room);
  }, HOST_TRANSFER_MS);

  room.disconnectTimers.set(`${playerId}:host`, hostTimer);
  ensureAutoplayTimers(room);
}

/** Every offline seat needs a timer each round, not only the round it dropped in. */
function ensureAutoplayTimers(room: Room): void {
  if (room.sockets.size === 0) return;
  for (const { id, isAi, connected } of room.state.players) {
    const key = `${id}:auto`;
    if (isAi || connected || room.disconnectTimers.has(key)) continue;
    room.disconnectTimers.set(
      key,
      setTimeout(() => {
        room.disconnectTimers.delete(key);
        autoPlayDisconnectedPlayer(room, id);
      }, DISCONNECT_AUTOPLAY_MS)
    );
  }
}

function beginRound(room: Room): void {
  clearAiTimers(room);
  room.state = startNewRound(room.state);
  broadcast(room);
  scheduleAiAssignments(room);
  ensureAutoplayTimers(room);
}

function returnToLobby(room: Room): void {
  clearAiTimers(room);
  const players = room.state.players.map((p) => ({ ...p, score: 0 }));
  room.state = createInitialGameState(room.state.roomCode, players);
  broadcast(room);
}

function clearPlayerDisconnectTimers(room: Room, playerId: string): void {
  clearDisconnectTimer(room, `${playerId}:host`);
  clearDisconnectTimer(room, `${playerId}:auto`);
}

function scheduleEmptyRoomCleanup(room: Room): void {
  cancelEmptyRoomTimer(room);
  room.emptyRoomTimer = setTimeout(() => {
    room.emptyRoomTimer = null;
    if (room.sockets.size > 0) return;
    destroyRoom(room);
  }, EMPTY_ROOM_GRACE_MS);
}

function resolveRoundIfReady(room: Room): void {
  const allSubmitted = room.state.hands.every((h) => h.assignment !== null);
  if (!allSubmitted) return;

  room.state.phase = "resolving";
  broadcast(room);

  const result = resolveRound(
    room.state.hands,
    room.state.players,
    room.playerOrder
  );

  for (const p of room.state.players) {
    p.score = result.scoresAfter[p.id] ?? p.score;
  }

  room.state.lastRoundResult = result;
  room.state.phase = "round-summary";

  const winnerId = checkWinner(result.scoresAfter);
  if (winnerId) {
    room.state.winnerId = winnerId;
    // Stay on round-summary so players can review the final round
  }

  broadcast(room);
}

function applyAssignment(
  room: Room,
  playerId: string,
  assignment: CardAssignment
): string | null {
  if (room.state.phase !== "assigning") return "Not in assignment phase.";

  const hand = room.state.hands.find((h) => h.playerId === playerId);
  if (!hand) return "No hand dealt.";
  if (hand.assignment) return "You already locked in.";

  const err = validateAssignment(hand.cards, assignment);
  if (err) return err;

  hand.assignment = assignment;
  resolveRoundIfReady(room);

  if (room.state.phase === "assigning") {
    broadcast(room);
  }

  return null;
}

function scheduleAiAssignments(room: Room): void {
  clearAiTimers(room);
  if (room.state.phase !== "assigning") return;

  const aiHands = room.state.hands.filter((h) => {
    const player = room.state.players.find((p) => p.id === h.playerId);
    return player?.isAi && h.assignment === null;
  });

  aiHands.forEach((hand, index) => {
    const delay = 700 + index * 1100 + Math.random() * 400;
    const timer = setTimeout(() => {
      if (room.state.phase !== "assigning") return;
      const currentHand = room.state.hands.find((h) => h.playerId === hand.playerId);
      if (!currentHand || currentHand.assignment) return;
      const assignment = computeAssignment(currentHand.cards);
      applyAssignment(room, hand.playerId, assignment);
    }, delay);
    room.aiTimers.push(timer);
  });
}

function setupRoom(
  roomCode: string,
  players: Player[],
  hostWs: WebSocket,
  hostId: string
): Room {
  const state = createInitialGameState(roomCode, players);
  const room: Room = {
    state,
    sockets: new Map([[hostId, hostWs]]),
    tokens: new Map(),
    playerOrder: players.map((p) => p.id),
    aiTimers: [],
    emptyRoomTimer: null,
    disconnectTimers: new Map(),
  };
  rooms.set(roomCode, room);
  return room;
}

export function createRoom(
  playerName: string,
  ws: WebSocket
): { roomCode: string; playerId: string; token: string } {
  const roomCode = generateRoomCode();
  const playerId = generatePlayerId();
  const host: Player = {
    id: playerId,
    name: cleanName(playerName, "Host"),
    score: 0,
    connected: true,
    isHost: true,
    isAi: false,
  };

  const room = setupRoom(roomCode, [host], ws, playerId);
  return { roomCode, playerId, token: issueToken(room, playerId) };
}

export function createRoomVsAi(
  playerName: string,
  ws: WebSocket,
  aiCount: number
): { roomCode: string; playerId: string; token: string } {
  const count = Math.max(1, Math.min(MAX_PLAYERS - 1, cleanCount(aiCount)));
  const roomCode = generateRoomCode();
  const playerId = generatePlayerId();
  const host: Player = {
    id: playerId,
    name: cleanName(playerName, "Player"),
    score: 0,
    connected: true,
    isHost: true,
    isAi: false,
  };

  const aiPlayers = Array.from({ length: count }, () => createAiPlayer());
  const room = setupRoom(roomCode, [host, ...aiPlayers], ws, playerId);

  // Auto-start solo game after a brief moment
  const timer = setTimeout(() => {
    if (room.state.phase !== "lobby") return;
    beginRound(room);
  }, 600);
  room.aiTimers.push(timer);

  return { roomCode, playerId, token: issueToken(room, playerId) };
}

export function addAiOpponents(
  playerId: string,
  count: number
): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player?.isHost) return "Only the host can add AI opponents.";
  if (room.state.phase !== "lobby") return "Game already in progress.";

  const toAdd = Math.max(0, Math.min(cleanCount(count), MAX_PLAYERS - room.state.players.length));
  if (toAdd <= 0) return `Room is full (max ${MAX_PLAYERS} players including AI).`;

  for (let i = 0; i < toAdd; i++) {
    const ai = createAiPlayer();
    room.state.players.push(ai);
    room.playerOrder.push(ai.id);
  }

  broadcast(room);
  return null;
}

export function joinRoom(
  roomCode: string,
  playerName: string,
  ws: WebSocket
): { playerId: string; token: string } | { error: string } {
  const room = rooms.get(roomCode.toUpperCase());
  if (!room) return { error: "Room not found." };
  if (room.state.phase !== "lobby") return { error: "Game already in progress." };
  if (room.state.players.length >= MAX_PLAYERS) {
    return { error: `Room is full (max ${MAX_PLAYERS} players including AI).` };
  }

  const playerId = generatePlayerId();
  const player: Player = {
    id: playerId,
    name: cleanName(playerName, `Player ${room.state.players.length + 1}`),
    score: 0,
    connected: true,
    isHost: false,
    isAi: false,
  };

  room.state.players.push(player);
  room.sockets.set(playerId, ws);
  room.playerOrder.push(playerId);

  const token = issueToken(room, playerId);
  broadcast(room);
  return { playerId, token };
}

export function reconnectPlayer(
  roomCode: string,
  playerId: string,
  token: string | undefined,
  ws: WebSocket
): boolean {
  const room = rooms.get(roomCode.toUpperCase());
  if (!room) return false;
  if (!token || room.tokens.get(playerId) !== token) return false;

  const player = room.state.players.find((p) => p.id === playerId);
  if (!player || player.isAi) return false;

  cancelEmptyRoomTimer(room);
  clearPlayerDisconnectTimers(room, playerId);
  player.connected = true;

  // Bind the new socket first, then close any stale prior connection.
  const previous = room.sockets.get(playerId);
  room.sockets.set(playerId, ws);
  if (previous && previous !== ws && previous.readyState === previous.OPEN) {
    try {
      previous.close();
    } catch {
      // Ignore close errors on the superseded connection.
    }
  }
  ensureAutoplayTimers(room);
  broadcast(room);
  return true;
}

/**
 * Mark a player disconnected. Only detach if `ws` is still the socket bound to
 * this player — otherwise a reconnect that beat the old close handler would
 * wipe the new connection and freeze the game.
 */
export function handleDisconnect(playerId: string, ws?: WebSocket): void {
  const room = getRoomByPlayer(playerId);
  if (!room) return;

  const current = room.sockets.get(playerId);
  if (ws && current && current !== ws) {
    // Stale close event from a replaced connection — leave the new socket alone.
    return;
  }

  const player = room.state.players.find((p) => p.id === playerId);
  if (player) player.connected = false;
  if (!ws || current === ws || !current) {
    room.sockets.delete(playerId);
  }

  if (room.sockets.size === 0) {
    clearAllDisconnectTimers(room);
    scheduleEmptyRoomCleanup(room);
    broadcast(room);
    return;
  }

  scheduleDisconnectRecovery(room, playerId);
  broadcast(room);
}

/** Fully removes a player and returns them to a clean lobby-ready state. */
export function leaveRoom(playerId: string): boolean {
  const room = getRoomByPlayer(playerId);
  if (!room) return false;

  const leaving = room.state.players.find((p) => p.id === playerId);
  if (!leaving || leaving.isAi) return false;

  room.sockets.delete(playerId);
  room.tokens.delete(playerId);
  clearPlayerDisconnectTimers(room, playerId);
  room.state.players = room.state.players.filter((p) => p.id !== playerId);
  room.playerOrder = room.playerOrder.filter((id) => id !== playerId);
  room.state.hands = room.state.hands.filter((h) => h.playerId !== playerId);

  const humansLeft = room.state.players.filter((p) => !p.isAi);
  if (humansLeft.length === 0) {
    destroyRoom(room);
    return true;
  }

  if (leaving.isHost) {
    transferHostIfNeeded(room);
  }

  // Nobody left to play against: don't let the last player collect free points.
  const midGame = room.state.phase !== "lobby" && !room.state.winnerId;
  if (midGame && !canStartGame(room.state)) {
    returnToLobby(room);
  } else if (room.state.phase === "assigning") {
    resolveRoundIfReady(room);
    if (room.state.phase === "assigning") broadcast(room);
  } else {
    broadcast(room);
  }

  return true;
}

export function startGame(playerId: string): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player?.isHost) return "Only the host can start the game.";
  if (!canStartGame(room.state)) {
    return `Need at least ${MIN_PLAYERS} players.`;
  }
  if (room.state.phase !== "lobby") return "Game already started.";

  beginRound(room);
  return null;
}

export function submitAssignment(
  playerId: string,
  assignment: CardAssignment
): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  return applyAssignment(room, playerId, assignment);
}

export function nextRound(playerId: string): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player) return "Not in a room.";
  const host = room.state.players.find((p) => p.isHost && !p.isAi);
  if (!player.isHost && host?.connected) return "Only the host can continue.";
  if (!player.isHost && !host?.connected) {
    // Host dropped — let any connected human advance so the table isn't stuck.
    transferHostIfNeeded(room, playerId);
  }
  if (room.state.phase !== "round-summary") return "Not ready for next round.";
  if (room.state.winnerId) return "This game is over.";

  beginRound(room);
  return null;
}

export function playAgain(playerId: string): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  const player = room.state.players.find((p) => p.id === playerId);
  if (!player) return "Not in a room.";
  const host = room.state.players.find((p) => p.isHost && !p.isAi);
  if (!player.isHost && host?.connected) return "Only the host can reset.";
  if (!player.isHost && !host?.connected) {
    transferHostIfNeeded(room, playerId);
  }

  if (!room.state.winnerId) return "This game isn't finished yet.";
  if (!canStartGame(room.state)) {
    returnToLobby(room);
    return null;
  }

  room.state = createInitialGameState(
    room.state.roomCode,
    room.state.players.map((p) => ({ ...p, score: 0 }))
  );
  beginRound(room);
  return null;
}

export function acknowledgeVictory(playerId: string): string | null {
  const room = getRoomByPlayer(playerId);
  if (!room) return "Not in a room.";
  if (room.state.phase !== "round-summary" || !room.state.winnerId) {
    return "No victory to show yet.";
  }

  room.state.phase = "finished";
  broadcast(room);
  return null;
}

export function getRoomState(roomCode: string): GameState | undefined {
  return rooms.get(roomCode.toUpperCase())?.state;
}
