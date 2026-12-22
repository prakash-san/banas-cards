/** Regression tests: private hands, seat security, fair scoring, no frozen rounds. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const PORT = 3800 + Math.floor(Math.random() * 100);
const server = spawn("node", ["dist/server.js"], {
  env: { ...process.env, PORT: String(PORT), BANAS_DISCONNECT_AUTOPLAY_MS: "700", BANAS_HOST_TRANSFER_MS: "300" },
  stdio: ["ignore", "ignore", "inherit"],
});

async function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const c = { ws, raw: [], errors: [], send: (o) => ws.send(JSON.stringify(o)) };
  ws.on("message", (buf) => {
    const m = JSON.parse(buf);
    c.last = m.type;
    if (m.type === "joined" || m.type === "reconnected") Object.assign(c, { id: m.playerId, code: m.roomCode, token: m.token, state: m.state });
    if (m.type === "state") { c.raw.push(m.states); c.state = m.states[c.id]; }
    if (m.type === "error") c.errors.push(m.message);
  });
  await new Promise((ok, no) => { ws.once("open", ok); ws.once("error", no); });
  return c;
}

const assign = (c, [p, s, i] = [0, 1, 2]) => c.send({
  type: "assign",
  assignment: { power: c.state.myHand[p].id, speed: c.state.myHand[s].id, intelligence: c.state.myHand[i].id },
});

async function table(n) {
  const all = [await client()];
  all[0].send({ type: "create", playerName: "P0" });
  await sleep(60);
  for (let i = 1; i < n; i++) {
    const c = await client();
    c.send({ type: "join", roomCode: all[0].code, playerName: `P${i}` });
    await sleep(60);
    all.push(c);
  }
  all[0].send({ type: "start" });
  await sleep(60);
  return all;
}

try {
  await sleep(700);
  {
    const [a, b] = await table(2);
    assert(a.raw.every((states) => Object.keys(states).every((id) => id === a.id)));
    console.log("PASS: players only receive their own hand");

    assign(b); await sleep(50);
    const locked = { ...b.state.myAssignment };
    assign(b, [2, 1, 0]); await sleep(50);
    assert.deepEqual(b.state.myAssignment, locked);
    assert.equal(b.errors.length, 1);
    console.log("PASS: a locked choice can't be changed");

    const thief = await client();
    thief.send({ type: "reconnect", roomCode: a.code, playerId: b.id }); await sleep(50);
    assert.equal(thief.last, "reconnect-failed");
    console.log("PASS: a seat can't be taken with a player id alone");

    a.send({ type: "play-again" }); await sleep(50);
    assert.equal(a.state.round, 1);
    assert.equal(a.errors.length, 1);
    console.log("PASS: the host can't reset a game in progress");

    a.send({ type: "leave" }); await sleep(50);
    assert.equal(b.state.phase, "lobby");
    assert.equal(b.state.players[0].score, 0);
    console.log("PASS: the last player gets no free points");
  }
  {
    const [a, b, c] = await table(3);
    c.ws.terminate();
    for (const round of [1, 2, 3]) {
      assert.equal(a.state.round, round);
      assign(a); assign(b); await sleep(1000);
      assert.equal(a.state.phase, "round-summary");
      a.send({ type: "next-round" }); await sleep(60);
    }
    console.log("PASS: an offline player never freezes later rounds");
  }
  {
    const [a, b] = await table(2);
    for (let i = 0; i < 60 && !a.state.winnerId; i++) {
      assign(a); assign(b); await sleep(25);
      if (!a.state.winnerId) { a.send({ type: "next-round" }); await sleep(25); }
    }
    assert(a.state.winnerId);
    const { round } = a.state;
    a.send({ type: "next-round" }); await sleep(40);
    assert.equal(a.state.round, round);
    a.send({ type: "play-again" }); await sleep(40);
    assert.equal(a.state.round, 1);
    console.log("PASS: a finished game stops, and a rematch starts clean");
  }
} catch (err) {
  console.error("FAIL:", err);
  process.exitCode = 1;
} finally {
  server.kill();
  setTimeout(() => process.exit(), 100);
}
