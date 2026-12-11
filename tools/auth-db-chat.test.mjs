import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDb } from '../server/db.js';
import { handleApi } from '../server/api.js';
import { attachMultiplayer } from '../server/multiplayer.js';

function createAppServer(db) {
  const server = http.createServer(async (req, res) => {
    if (await handleApi(req, res, db)) return;
    res.writeHead(404);
    res.end();
  });
  const mp = attachMultiplayer(server, { cap: 1, db });
  return { server, mp };
}

test('guest login, save persistence, and Google account upgrade work with DB store', async (t) => {
  const db = createDb('');
  await db.init();
  const { server } = createAppServer(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // Initial unauthenticated check
  const me0 = await fetch(`${base}/api/auth/me`).then((r) => r.json());
  assert.equal(me0.authenticated, false);

  // Guest login creates player + session cookie
  const guestRes = await fetch(`${base}/api/auth/guest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'RacerOne', saveData: { version: 1, credits: 50000 } }),
  });
  assert.equal(guestRes.status, 200);
  const cookie = guestRes.headers.get('set-cookie').split(';')[0];
  const guestData = await guestRes.json();
  assert.equal(guestData.player.authType, 'guest');
  assert.equal(guestData.player.name, 'RacerOne');

  // Authenticated /api/auth/me returns the player
  const me1 = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.equal(me1.authenticated, true);
  assert.equal(me1.player.name, 'RacerOne');
  assert.equal(me1.player.saveData.credits, 50000);

  // Cloud save updates DB record
  const saveRes = await fetch(`${base}/api/player/save`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'RacerOne', saveData: { version: 1, credits: 75000 } }),
  });
  assert.equal(saveRes.status, 200);
  const me2 = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.equal(me2.player.saveData.credits, 75000);

  // Upgrading guest player to Google preserves progress
  const { player: upgraded } = await db.upsertGooglePlayer({
    currentPlayer: me2.player,
    sub: 'google-sub-123',
    email: 'driver@example.com',
    avatarUrl: 'https://example.com/a.png',
    defaultName: 'GoogleDriver',
  });
  assert.equal(upgraded.id, me2.player.id);
  assert.equal(upgraded.authType, 'google');
  assert.equal(upgraded.saveData.credits, 75000);

  // Logout invalidates session
  await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
  const me3 = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } }).then((r) => r.json());
  assert.equal(me3.authenticated, false);
});

test('all-chat broadcasts across worlds and delivers recent history on join', async (t) => {
  const db = createDb('');
  await db.init();
  const { server } = createAppServer(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await db.close();
  });
  const wsBase = `ws://127.0.0.1:${server.address().port}/ws`;

  const connect = (url, name) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const msgs = [];
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        msgs.push(m);
        if (m.t === 'welcome') resolve({ ws, msgs });
      };
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', name, b: 'dev' }));
      ws.onerror = reject;
    });

  // cap=1 forces p1 into world 1 and p2 into world 2
  const p1 = await connect(`${wsBase}?world=1`, 'World1Driver');
  const p2 = await connect(`${wsBase}?world=2`, 'World2Driver');

  p1.ws.send(JSON.stringify({ t: 'chat', channel: 'all', m: 'Hello all worlds!' }));
  await new Promise((r) => setTimeout(r, 80));

  const p2Chat = p2.msgs.find((m) => m.t === 'chat');
  assert.ok(p2Chat, 'player in world 2 should receive all-chat from world 1');
  assert.equal(p2Chat.name, 'World1Driver');
  assert.equal(p2Chat.m, 'Hello all worlds!');
  assert.equal(p2Chat.channel, 'all');

  p1.ws.close();
  p2.ws.close();
  await new Promise((r) => setTimeout(r, 50));

  // New joiner receives persisted chat_history
  const p3 = await connect(`${wsBase}?world=1`, 'LateJoiner');
  await new Promise((r) => setTimeout(r, 50));
  const hist = p3.msgs.find((m) => m.t === 'chat_history');
  assert.ok(hist && hist.messages.length === 1);
  assert.equal(hist.messages[0].m, 'Hello all worlds!');
  p3.ws.close();
});
