// HTTP JSON API for player accounts, Google OAuth, cloud save sync, and All-Chat history.
import {
  SESSION_COOKIE,
  OAUTH_STATE_COOKIE,
  googleConfig,
  parseCookies,
  isSecureRequest,
  requestOrigin,
  makeSessionCookie,
  clearCookieHeader,
  makeOAuthStateCookie,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  adminEmail,
  isAdminEmail,
  isAdminPlayer,
} from './auth.js';
import { getDb, sanitizeDriverName, isReservedUsername, UsernameTakenError } from './db.js';

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(text);
}

async function completeAdminGoogleSignIn(db, profile) {
  const { player, sessionToken } = await db.upsertGooglePlayer({
    currentPlayer: null,
    ...profile,
  });
  let finalPlayer = player;
  if (finalPlayer?.needsUsername && (await db.isUsernameAvailable('admin', finalPlayer.id, { allowReserved: true }))) {
    finalPlayer = (await db.setUsername(finalPlayer.id, 'admin', { allowReserved: true })) || finalPlayer;
  }
  return { player: finalPlayer, sessionToken };
}

export async function handleApi(req, res, db = getDb(), { exchangeCode = exchangeGoogleCode } = {}) {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) return false;

  const secure = isSecureRequest(req);
  const cookies = parseCookies(req);
  const sessionToken = cookies[SESSION_COOKIE] || '';
  const gcfg = googleConfig();

  try {
    if (url.pathname === '/api/auth/me' && req.method === 'GET') {
      const player = await db.getPlayerBySessionToken(sessionToken);
      sendJson(res, 200, {
        authenticated: Boolean(player),
        googleEnabled: gcfg.enabled,
        googleClientId: gcfg.enabled ? gcfg.clientId : null,
        player,
      });
      return true;
    }

    if (url.pathname === '/api/auth/check-name' && req.method === 'GET') {
      const rawName = url.searchParams.get('name') || '';
      const clean = sanitizeDriverName(rawName, '');
      if (clean.length < 2) {
        sendJson(res, 200, { available: false, normalized: clean, reason: 'Username must be at least 2 characters.' });
        return true;
      }
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      const allowReserved = isAdminPlayer(currentPlayer);
      const available = await db.isUsernameAvailable(clean, currentPlayer?.id || null, { allowReserved });
      const reason = available
        ? ''
        : !allowReserved && isReservedUsername(clean)
          ? 'That username is reserved.'
          : 'That username is already taken.';
      sendJson(res, 200, {
        available,
        normalized: clean,
        reason,
      });
      return true;
    }

    if (url.pathname === '/api/auth/username' && req.method === 'POST') {
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      if (!currentPlayer) {
        sendJson(res, 401, { error: 'Not authenticated.' });
        return true;
      }
      const body = await readJsonBody(req);
      const name = sanitizeDriverName(body.name, '');
      if (name.length < 2) {
        sendJson(res, 400, { error: 'Username must be 2–16 characters.' });
        return true;
      }
      const allowReserved = isAdminPlayer(currentPlayer);
      const player = await db.setUsername(currentPlayer.id, name, { allowReserved });
      sendJson(res, 200, { ok: true, player });
      return true;
    }

    if (url.pathname === '/api/auth/guest' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = sanitizeDriverName(body.name, '');
      if (name.length < 2) {
        sendJson(res, 400, { error: 'Please enter a username (2–16 characters).' });
        return true;
      }
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      const { player, sessionToken: nextToken } = await db.createOrUpdateGuest({
        currentPlayer,
        name,
        saveData: body.saveData,
      });
      const headers = nextToken ? { 'Set-Cookie': makeSessionCookie(nextToken, secure) } : {};
      sendJson(res, 200, { ok: true, player }, headers);
      return true;
    }

    if (url.pathname === '/api/auth/google/code' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.code || typeof body.code !== 'string') {
        sendJson(res, 400, { error: 'Missing Google authorization code.' });
        return true;
      }
      const profile = await exchangeCode({ code: body.code, redirectUri: 'postmessage' });
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      const { player, sessionToken: nextToken } = await db.upsertGooglePlayer({
        currentPlayer,
        ...profile,
        saveData: body.saveData,
      });
      const headers = nextToken ? { 'Set-Cookie': makeSessionCookie(nextToken, secure) } : {};
      sendJson(res, 200, { ok: true, player }, headers);
      return true;
    }

    if (url.pathname === '/api/auth/google' && req.method === 'GET') {
      if (!gcfg.enabled) {
        sendJson(res, 503, { error: 'Google sign-in is not configured.' });
        return true;
      }
      const nextParam = url.searchParams.get('next') || '';
      const nextTarget = nextParam === '/admin/' || nextParam === '/admin' ? 'admin' : 'game';
      const { state, url: authUrl } = buildGoogleAuthUrl(req, nextTarget);
      res.writeHead(302, {
        Location: authUrl,
        'Set-Cookie': makeOAuthStateCookie(state, secure),
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    if (url.pathname === '/api/auth/google/callback' && req.method === 'GET') {
      const errParam = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const expectedState = cookies[OAUTH_STATE_COOKIE] || '';
      const clearState = clearCookieHeader(OAUTH_STATE_COOKIE, secure);
      const isAdminFlow = typeof (state || expectedState) === 'string' && String(state || expectedState).endsWith('.admin');
      if (errParam || !code || !state || state !== expectedState) {
        res.writeHead(302, {
          Location: isAdminFlow ? '/admin/?auth=error' : '/?auth=error',
          'Set-Cookie': clearState,
          'Cache-Control': 'no-store',
        });
        res.end();
        return true;
      }
      const redirectUri = `${requestOrigin(req)}/api/auth/google/callback`;
      const profile = await exchangeCode({ code, redirectUri });
      if (isAdminFlow) {
        if (!profile.emailVerified || !isAdminEmail(profile.email)) {
          res.writeHead(302, {
            Location: '/admin/?auth=forbidden',
            'Set-Cookie': clearState,
            'Cache-Control': 'no-store',
          });
          res.end();
          return true;
        }
        const { sessionToken: nextToken } = await completeAdminGoogleSignIn(db, profile);
        const setCookies = [clearState];
        if (nextToken) setCookies.push(makeSessionCookie(nextToken, secure));
        res.writeHead(302, {
          Location: '/admin/',
          'Set-Cookie': setCookies,
          'Cache-Control': 'no-store',
        });
        res.end();
        return true;
      }
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      const { sessionToken: nextToken } = await db.upsertGooglePlayer({
        currentPlayer,
        ...profile,
      });
      const setCookies = [clearState];
      if (nextToken) setCookies.push(makeSessionCookie(nextToken, secure));
      res.writeHead(302, {
        Location: '/?auth=google',
        'Set-Cookie': setCookies,
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      await db.deleteSession(sessionToken);
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader(SESSION_COOKIE, secure) });
      return true;
    }

    if (url.pathname === '/api/player/save' && (req.method === 'PUT' || req.method === 'POST')) {
      const currentPlayer = await db.getPlayerBySessionToken(sessionToken);
      if (!currentPlayer) {
        sendJson(res, 401, { error: 'Not authenticated' });
        return true;
      }
      const body = await readJsonBody(req);
      const saveData = body.saveData && typeof body.saveData === 'object' ? body.saveData : null;
      const player = await db.updatePlayerSave(currentPlayer.id, {
        name: body.name || saveData?.name,
        saveData,
      });
      sendJson(res, 200, { ok: true, player });
      return true;
    }

    if (url.pathname === '/api/chat/history' && req.method === 'GET') {
      const messages = await db.getRecentChat(40);
      sendJson(res, 200, { messages });
      return true;
    }

    // ------------------------------------------------------------ Admin API
    if (url.pathname === '/api/admin/me' && req.method === 'GET') {
      const player = await db.getPlayerBySessionToken(sessionToken);
      const authenticated = isAdminPlayer(player);
      const configured = Boolean(adminEmail() && gcfg.enabled);
      sendJson(res, 200, {
        authenticated,
        configured,
        googleEnabled: gcfg.enabled,
        googleClientId: gcfg.enabled ? gcfg.clientId : null,
        admin: authenticated ? { id: player.id, name: player.name, email: player.email, avatarUrl: player.avatarUrl } : null,
        signedInEmail: player?.authType === 'google' ? player.email : null,
        signedInType: player ? player.authType : null,
      });
      return true;
    }

    if (url.pathname === '/api/admin/google' && req.method === 'POST') {
      if (!gcfg.enabled || !adminEmail()) {
        sendJson(res, 503, { error: 'Google sign-in is not configured on this server.' });
        return true;
      }
      const body = await readJsonBody(req);
      if (!body.code || typeof body.code !== 'string') {
        sendJson(res, 400, { error: 'Missing Google authorization code.' });
        return true;
      }
      const profile = await exchangeCode({ code: body.code, redirectUri: 'postmessage' });
      if (!profile.emailVerified || !isAdminEmail(profile.email)) {
        sendJson(res, 403, { error: 'Access denied. Only the authorized admin Google account can sign in.' });
        return true;
      }
      const { player, sessionToken: nextToken } = await completeAdminGoogleSignIn(db, profile);
      const headers = nextToken ? { 'Set-Cookie': makeSessionCookie(nextToken, secure) } : {};
      sendJson(
        res,
        200,
        {
          ok: true,
          admin: { id: player.id, name: player.name, email: player.email, avatarUrl: player.avatarUrl },
        },
        headers
      );
      return true;
    }

    if (url.pathname === '/api/admin/login') {
      sendJson(res, 404, { error: 'API route not found' });
      return true;
    }

    if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
      await db.deleteSession(sessionToken);
      sendJson(
        res,
        200,
        { ok: true },
        {
          'Set-Cookie': [
            clearCookieHeader(SESSION_COOKIE, secure),
            clearCookieHeader('horizon_admin_session', secure),
          ],
        }
      );
      return true;
    }

    if (url.pathname.startsWith('/api/admin/')) {
      const adminUser = await db.getPlayerBySessionToken(sessionToken);
      if (!adminUser) {
        sendJson(res, 401, { error: 'Google sign-in required.' });
        return true;
      }
      if (!isAdminPlayer(adminUser)) {
        sendJson(res, 403, { error: 'Access denied. Only the authorized Google admin account can access /admin.' });
        return true;
      }
      if (url.pathname === '/api/admin/overview' && req.method === 'GET') {
        const overview = await db.getAdminOverview();
        sendJson(res, 200, overview);
        return true;
      }
      if (url.pathname === '/api/admin/players' && req.method === 'GET') {
        const result = await db.listAdminPlayers({
          q: url.searchParams.get('q') || '',
          filter: url.searchParams.get('filter') || 'all',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        });
        sendJson(res, 200, result);
        return true;
      }
      if (url.pathname.startsWith('/api/admin/players/') && req.method === 'DELETE') {
        const playerId = decodeURIComponent(url.pathname.slice('/api/admin/players/'.length));
        const ok = await db.deletePlayer(playerId);
        sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Player not found' });
        return true;
      }
      if (url.pathname === '/api/admin/chat' && req.method === 'GET') {
        const result = await db.listAdminChat({
          q: url.searchParams.get('q') || '',
          authType: url.searchParams.get('authType') || 'all',
          worldId: url.searchParams.get('worldId'),
          limit: url.searchParams.get('limit') || 100,
          offset: url.searchParams.get('offset') || 0,
        });
        sendJson(res, 200, result);
        return true;
      }
      if (url.pathname === '/api/admin/chat' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const msg = String(body.message ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 160);
        if (!msg) {
          sendJson(res, 400, { error: 'Message cannot be empty.' });
          return true;
        }
        const entry = await db.insertChatMessage({
          playerId: null,
          senderName: body.senderName ? String(body.senderName).slice(0, 16) : 'HORIZON ADMIN',
          authType: 'admin',
          worldId: 0,
          channel: 'all',
          message: msg,
        });
        sendJson(res, 200, { ok: true, entry });
        return true;
      }
      if (url.pathname.startsWith('/api/admin/chat/') && req.method === 'DELETE') {
        const msgId = decodeURIComponent(url.pathname.slice('/api/admin/chat/'.length));
        const ok = await db.deleteChatMessage(msgId);
        sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Chat message not found' });
        return true;
      }
    }

    sendJson(res, 404, { error: 'API route not found' });
    return true;
  } catch (err) {
    if (err instanceof UsernameTakenError || err?.status === 409) {
      if (!res.headersSent) sendJson(res, 409, { error: err.message });
      return true;
    }
    console.error('[api]', err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message || 'Internal error' });
    return true;
  }
}
