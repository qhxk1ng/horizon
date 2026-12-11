import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDb } from '../server/db.js';
import { handleApi } from '../server/api.js';
import { attachMultiplayer } from '../server/multiplayer.js';

function startTestServer(db, exchangeCode) {
  const server = http.createServer(async (req, res) => {
    if (await handleApi(req, res, db, { exchangeCode })) return;
    res.writeHead(404);
    res.end();
  });
  const mp = attachMultiplayer(server, { cap: 2, db });
  return { server, mp };
}

test('admin API allows only authorized Google account, removes password auth, tracks live users, and deletes users', async (t) => {
  const prevEnv = {
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
  };
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.ADMIN_EMAIL = 'abrahambennyy@gmail.com';
  const exchangeCode = async ({ code }) => {
    if (code === 'code-other') {
      return { sub: 'sub-other', email: 'other@gmail.com', emailVerified: true, avatarUrl: null, defaultName: 'Other' };
    }
    if (code === 'code-unverified') {
      return { sub: 'sub-unverified', email: 'abrahambennyy@gmail.com', emailVerified: false, avatarUrl: null, defaultName: 'Fake' };
    }
    if (code === 'code-admin') {
      return { sub: 'sub-admin', email: 'abrahambennyy@gmail.com', emailVerified: true, avatarUrl: null, defaultName: 'Abraham' };
    }
    throw new Error('Unknown code');
  };
  const db = createDb('');
  await db.init();
  const { server } = startTestServer(db, exchangeCode);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((r) => server.close(r));
    await db.close();
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const wsBase = `ws://127.0.0.1:${server.address().port}/ws`;

  // Unauthenticated admin access rejected
  const unauth = await fetch(`${base}/api/admin/overview`);
  assert.equal(unauth.status, 401);

  // Password login route has been removed
  const oldLogin = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'admin' }),
  });
  assert.equal(oldLogin.status, 404);

  // Wrong Google email rejected
  const otherLogin = await fetch(`${base}/api/admin/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'code-other' }),
  });
  assert.equal(otherLogin.status, 403);

  // Unverified admin email rejected
  const unverifiedLogin = await fetch(`${base}/api/admin/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'code-unverified' }),
  });
  assert.equal(unverifiedLogin.status, 403);

  // Regular logged-in non-admin Google user cannot access /api/admin/*
  const { sessionToken: otherTok } = await db.upsertGooglePlayer({
    currentPlayer: null,
    sub: 'sub-regular',
    email: 'regular@gmail.com',
    emailVerified: true,
    avatarUrl: null,
    defaultName: 'Regular',
  });
  const regularForbidden = await fetch(`${base}/api/admin/overview`, {
    headers: { Cookie: `horizon_session=${encodeURIComponent(otherTok)}` },
  });
  assert.equal(regularForbidden.status, 403);

  // Authorized admin Google login issues session cookie and claims admin username
  const okLogin = await fetch(`${base}/api/admin/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'code-admin' }),
  });
  assert.equal(okLogin.status, 200);
  const okBody = await okLogin.json();
  assert.equal(okBody.admin.email, 'abrahambennyy@gmail.com');
  assert.equal(okBody.admin.name, 'admin');
  const adminCookie = okLogin.headers.get('set-cookie').split(';')[0];

  const meAdmin = await fetch(`${base}/api/admin/me`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(meAdmin.authenticated, true);
  assert.equal(meAdmin.admin.name, 'admin');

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

  // Overview shows 1 online user, 4 total players (regular + admin + guestAlpha + gUser), and 1 chat message
  const ov = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(ov.onlineCount, 1);
  assert.equal(ov.totalPlayers, 4);
  assert.equal(ov.googlePlayers, 3);
  assert.equal(ov.guestPlayers, 1);
  assert.equal(ov.newUsers24h, 4);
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
  assert.equal(ovFinal.totalPlayers, 3);

  // Admin logout invalidates session
  const out = await fetch(`${base}/api/admin/logout`, { method: 'POST', headers: { Cookie: adminCookie } });
  assert.equal(out.status, 200);
  const meAfterLogout = await fetch(`${base}/api/admin/me`, { headers: { Cookie: adminCookie } }).then((r) => r.json());
  assert.equal(meAfterLogout.authenticated, false);
  const ovAfterLogout = await fetch(`${base}/api/admin/overview`, { headers: { Cookie: adminCookie } });
  assert.equal(ovAfterLogout.status, 401);
});
