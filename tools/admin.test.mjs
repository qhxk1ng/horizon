import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDb } from '../server/db.js';
import { handleApi } from '../server/api.js';
import { attachMultiplayer } from '../server/multiplayer.js';

function startTestServer(db) {
  const server = http.createServer(async (req, res) => {
    if (await handleApi(req, res, db)) return;
    res.writeHead(404);
    res.end();
  });
  const mp = attachMultiplayer(server, { cap: 2, db });
  return { server, mp };
}

test('admin API enforces auth, tracks live online users, lists/filters players, and searches/moderates chat logs', async (t) => {
  const prevAdminPass = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin-secret-xyz';
  const db = createDb('');
  await db.init();
  const { server } = startTestServer(db);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    if (prevAdminPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPass;
    await new Promise((r) => server.close(r));
    await db.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const wsBase = `ws://127.0.0.1:${server.address().port}/ws`;

  // Unauthenticated admin access rejected
  const unauth = await fetch(`${base}/api/admin/overview`);
  assert.equal(unauth.status, 401);

  // Wrong password rejected
  const badLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  // Valid admin login issues cookie
  const okLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-admin-secret-xyz' }),
  });
  assert.equal(okLogin.status, 200);
  const adminCookie = okLogin.headers.get('set-cookie').split(';')[0];

  // Create a guest user and a Google user in DB
  const { player: guestAlpha } = await db.createOrUpdateGuest({ currentPlayer: null, name: 'GuestAlpha', saveData: { version: 1, credits: 52000, level: 3 } });
  const { player: gUser } = await db.upsertGooglePlayer({
    currentPlayer: null,
    sub: 'g-sub-admin-test',
    email: 'google@horizon.haadit.com',
    avatarUrl: null,
    defaultName: 'GooglePro',
    saveData: { version: 1, credits: 150000, level: 9 },
  });
  await db.setUsername(gUser.id, 'GooglePro');

  // Connect live WebSocket player
  const ws = await new Promise((resolve, reject) => {
    const s = new WebSocket(`${wsBase}?world=1`);
    s.onopen = () => s.send(JSON.stringify({ t: 'hello', name: 'GuestAlpha', car: 'gt3', paint: '#1fd8ff', b: 'dev' }));
    s.onmessage = (e) => {
      if (JSON.parse(e.data).t === 'welcome') resolve(s);
    };
    s.onerror = reject;
  });

  ws.send(JSON.stringify({ t: 'chat', channel: 'all', m: 'Looking for a drift race!' }));
  await new Promise((r) => setTimeout(r, 60));

  // Overview shows 1 online user, 2 total/new users, and 1 chat message
  const ov = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(ov.onlineCount, 1);
  assert.equal(ov.totalPlayers, 2);
  assert.equal(ov.googlePlayers, 1);
  assert.equal(ov.guestPlayers, 1);
  assert.equal(ov.newUsers24h, 2);
  assert.equal(ov.onlineUsers[0].name, 'GuestAlpha');
  assert.equal(ov.onlineUsers[0].car, 'gt3');

  // Search/filter players
  const gPlayers = await fetch(`${base}/api/admin/players?filter=google&q=googlepro`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(gPlayers.total, 1);
  assert.equal(gPlayers.players[0].email, 'google@horizon.haadit.com');
  assert.equal(gPlayers.players[0].level, 9);

  // Admin broadcast + search chat logs + delete message
  const bcast = await fetch(`${base}/api/admin/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ message: 'Server event starting now' }),
  }).then((r) => r.json());
  assert.equal(bcast.ok, true);

  const chatRes = await fetch(`${base}/api/admin/chat?q=drift`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(chatRes.total, 1);
  assert.equal(chatRes.messages[0].m, 'Looking for a drift race!');

  const delChat = await fetch(`${base}/api/admin/chat/${chatRes.messages[0].id}`, { method: 'DELETE', headers: { Cookie: adminCookie } });
  assert.equal(delChat.status, 200);

  const chatAfter = await fetch(`${base}/api/admin/chat`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(chatAfter.total, 1);
  assert.equal(chatAfter.messages[0].authType, 'admin');

  // Close WS removes online presence
  ws.close();
  await new Promise((r) => setTimeout(r, 60));
  const ovAfter = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(ovAfter.onlineCount, 0);

  // Admin deletes user
  const delUser = await fetch(`${base}/api/admin/players/${encodeURIComponent(guestAlpha.id)}`, { method: 'DELETE', headers: { Cookie: adminCookie } });
  assert.equal(delUser.status, 200);
  const ovFinal = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(ovFinal.totalPlayers, 1);
});
