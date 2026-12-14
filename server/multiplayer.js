// Node transport for the multiplayer worlds (server/hub.js): used by `npm run dev` (attached
// to Vite's server) and by the production Node server. Cloudflare uses worker/index.js.
//   ws://host/ws?world=N   (N defaults to 1; a full world sends the client on to N+1)
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { World, worldNumber } from './hub.js';
import { getDb } from './db.js';
import { parseCookies, SESSION_COOKIE } from './auth.js';

export { PROTOCOL } from './hub.js';

export function attachMultiplayer(httpServer, { path = '/ws', log = false, build = 'dev', cap, db = getDb(), bots = false } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
  const worlds = new Map();
  const saved = new Map(); // world settings outlive an empty world while the server runs
  const podId = process.env.HOSTNAME || crypto.randomUUID();
  Promise.resolve(db.clearPodPresence(podId)).catch(() => {});
  const unsubscribeChat = db.subscribeChat((entry) => {
    const msg = { t: 'chat', ...entry };
    for (const w of worlds.values()) w.broadcast(msg);
  });

  const heartbeat = setInterval(() => {
    const active = [];
    for (const [worldId, w] of worlds) {
      for (const c of w.clients) if (!c.bot) active.push([worldId, c.id]);
    }
    Promise.resolve(db.heartbeatPresence(podId, active)).catch(() => {});
  }, 15000);
  if (heartbeat.unref) heartbeat.unref();

  const worldFor = (n) => {
    let w = worlds.get(n);
    if (!w) {
      const hasBots = bots && n === 1;
      w = new World({
        id: n,
        build,
        cap,
        log,
        bots: hasBots,
        keepAliveEmpty: hasBots,
        settings: saved.get(n),
        onSettings: (s) => saved.set(n, s),
        onChat: (client, message) => {
          Promise.resolve(
            db.insertChatMessage({
              playerId: client.playerId || null,
              senderName: client.name,
              authType: client.authType || 'guest',
              worldId: n,
              channel: 'all',
              message,
            })
          ).catch((err) => {
            if (log) console.error('[mp] chat store failed:', err.message);
          });
        },
        onJoin: async (client) => {
          Promise.resolve(
            db.upsertPresence({
              podId,
              socketId: client.id,
              playerId: client.playerId || null,
              name: client.name,
              authType: client.authType || 'guest',
              worldId: n,
              car: client.car,
              paint: client.paint,
            })
          ).catch(() => {});
          try {
            const messages = await db.getRecentChat(40);
            if (messages.length && !client.gone) {
              client.socket.send(JSON.stringify({ t: 'chat_history', messages }));
            }
          } catch {}
        },
        onProfile: (client) => {
          Promise.resolve(
            db.upsertPresence({
              podId,
              socketId: client.id,
              playerId: client.playerId || null,
              name: client.name,
              authType: client.authType || 'guest',
              worldId: n,
              car: client.car,
              paint: client.paint,
            })
          ).catch(() => {});
        },
        onLeave: (client) => {
          Promise.resolve(db.removePresence({ podId, worldId: n, socketId: client.id })).catch(() => {});
        },
        onEmpty: (empty) => worlds.get(n) === empty && !empty.keepAliveEmpty && worlds.delete(n),
      });
      worlds.set(n, w);
    }
    return w;
  };
  if (bots) worldFor(1);

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return;
    }
    if (url.pathname !== path) return;
    const n = worldNumber(url.searchParams.get('world'));
    const cookies = parseCookies(req);
    const sessionToken = cookies[SESSION_COOKIE] || '';
    const authPromise = sessionToken ? db.getPlayerBySessionToken(sessionToken).catch(() => null) : Promise.resolve(null);

    wss.handleUpgrade(req, socket, head, (ws) => {
      const world = worldFor(n);
      const client = world.connect({
        send: (text) => ws.readyState === 1 && ws.send(text),
        close: (code, reason) => ws.close(code, reason),
      });
      let chain = authPromise.then((player) => {
        if (player) client.authPlayer = player;
      });
      ws.on('message', (data) => {
        const text = data.toString('utf8');
        chain = chain.then(() => world.message(client, text)).catch(() => {});
      });
      ws.on('close', () => {
        chain.finally(() => world.disconnect(client));
      });
      ws.on('error', () => {});
    });
  });

  httpServer.on('close', () => {
    clearInterval(heartbeat);
    unsubscribeChat();
    Promise.resolve(db.clearPodPresence(podId)).catch(() => {});
    for (const w of worlds.values()) w.stop();
  });

  const stats = () => {
    const list = [...worlds.values()].map((w) => w.stats());
    return { players: list.reduce((n, w) => n + w.players, 0), worlds: list };
  };
  return { wss, worlds, stats };
}
