import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as THREE from 'three';
import { World } from '../server/hub.js';
import { attachMultiplayer } from '../server/multiplayer.js';
import { BOT_PROFILES } from '../server/bots.js';
import { S } from '../server/protocol.js';
import { CAR_BY_ID } from '../src/vehicle/carspecs.js';
import { createDb, isReservedUsername } from '../server/db.js';

const EXPECTED_NAMES = ['Grok', 'Kelvin', 'Rudolf', 'Claude', 'Marky'];

test('World with bots spawns all 5 named bots with valid car specs and stays online when humans leave', (t) => {
  const w = new World({ id: 1, bots: true, keepAliveEmpty: true });
  t.after(() => w.stop());

  assert.equal(w.size, 5);
  assert.deepEqual(
    [...w.clients].map((c) => c.name),
    EXPECTED_NAMES
  );
  for (const c of w.clients) {
    assert.equal(c.bot, true);
    assert.ok(CAR_BY_ID[c.car], `unknown car id ${c.car}`);
    assert.match(c.paint, /^#[0-9a-fA-F]{6}$/);
  }

  // Idle reaper must never disconnect bots
  for (const c of w.clients) c.lastSeen -= 600000;
  w.reap();
  assert.equal(w.size, 5);

  // Human connects, receives all 5 bots in welcome, then disconnects; bots remain online
  const sent = [];
  const sock = { send: (txt) => sent.push(JSON.parse(txt)), close() {} };
  const human = w.connect(sock);
  w.message(human, JSON.stringify({ t: 'hello', name: 'Tester', car: 'gt3', paint: '#ff2d87', b: 'dev' }));
  const welcome = sent.find((m) => m.t === 'welcome');
  assert.ok(welcome);
  assert.deepEqual(
    welcome.players.map((p) => p.name),
    EXPECTED_NAMES
  );
  assert.ok(welcome.players.every((p) => p.bot === true));
  assert.equal(w.size, 6);

  w.disconnect(human);
  assert.equal(w.size, 5);
});

test('all 5 bots drive continuously with finite 3D poses, unit quaternions, and road progression', (t) => {
  const w = new World({ id: 1, bots: true });
  t.after(() => w.stop());

  const fleet = w.botFleet;
  const startPos = fleet.bots.map((b) => ({ x: b.driver.x, z: b.driver.z }));
  const visitedRoads = fleet.bots.map((b) => new Set([b.driver.road.name]));
  const fakeHuman = w.connect({ send() {}, close() {} });
  w.message(fakeHuman, JSON.stringify({ t: 'hello', name: 'Observer', b: 'dev' }));

  let now = fleet.lastStepAt;
  for (let i = 0; i < 2400; i++) {
    now += 50; // 120 seconds total simulated driving
    fleet.step(now);
    for (let k = 0; k < fleet.bots.length; k++) {
      const b = fleet.bots[k];
      const d = b.driver;
      visitedRoads[k].add(d.road.name);
      assert.ok(Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.z), `${b.name} non-finite pos`);
      assert.ok(Number.isFinite(d.speed) && d.speed > 2, `${b.name} stalled at speed ${d.speed}`);
      assert.ok(b.state.every(Number.isFinite), `${b.name} non-finite state`);

      const qLen = Math.hypot(b.state[S.quat], b.state[S.quat + 1], b.state[S.quat + 2], b.state[S.quat + 3]);
      assert.ok(Math.abs(qLen - 1) < 0.01, `${b.name} unnormalized quat ${qLen}`);
    }
  }

  for (let k = 0; k < fleet.bots.length; k++) {
    const b = fleet.bots[k];
    const moved = Math.hypot(b.driver.x - startPos[k].x, b.driver.z - startPos[k].z);
    assert.ok(moved > 100 || visitedRoads[k].size > 1, `${b.name} failed to travel`);
    // Verify Euler YXZ quaternion matches Three.js Quaternion.setFromEuler
    const expectedQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(b.driver.pitch, b.driver.heading, b.driver.roll, 'YXZ'));
    const actualQ = new THREE.Quaternion(b.state[S.quat], b.state[S.quat + 1], b.state[S.quat + 2], b.state[S.quat + 3]).normalize();
    assert.ok(expectedQ.angleTo(actualQ) < 0.01, `${b.name} quat mismatch`);
  }
});

test('Node multiplayer server keeps 5 bots always online and streams moving snapshots over WebSocket', async (t) => {
  const db = createDb('');
  await db.init();
  const server = http.createServer();
  const mp = attachMultiplayer(server, { db, bots: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await db.close();
  });

  // Even before any human connects, World 1 has all 5 bots online, while DB presence stays clean
  assert.equal(mp.stats().players, 5);
  assert.equal((await db.getAdminOverview()).onlineCount, 0);

  const url = `ws://127.0.0.1:${server.address().port}/ws?world=1`;
  const snaps = [];
  const welcome = await new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', name: 'LiveViewer', car: 'gt', paint: '#ffffff', b: 'dev' }));
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'welcome') resolve({ ws, m });
      if (m.t === 'snap') snaps.push(m);
    };
    ws.onerror = reject;
  });

  assert.deepEqual(
    welcome.m.players.map((p) => p.name),
    EXPECTED_NAMES
  );
  await new Promise((r) => setTimeout(r, 250));
  welcome.ws.close();

  const botIds = new Set(welcome.m.players.map((p) => p.id));
  const seenPos = new Map();
  for (const snap of snaps) {
    for (const entry of snap.s) {
      if (!botIds.has(entry[S.id])) continue;
      const list = seenPos.get(entry[S.id]) || [];
      list.push([entry[S.pos], entry[S.pos + 2]]);
      seenPos.set(entry[S.id], list);
    }
  }
  assert.equal(seenPos.size, 5, 'expected snapshots from all 5 bots');
  for (const [id, pts] of seenPos) {
    assert.ok(pts.length >= 2, `bot ${id} sent too few snapshots`);
    const moved = Math.hypot(pts.at(-1)[0] - pts[0][0], pts.at(-1)[1] - pts[0][1]);
    assert.ok(moved > 0.2, `bot ${id} did not move across snapshots`);
  }

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(mp.stats().players, 5, '5 bots stay online after human disconnects');
  for (const p of BOT_PROFILES) assert.equal(isReservedUsername(p.name), true);
});
