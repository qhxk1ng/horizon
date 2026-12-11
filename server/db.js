// Player accounts, sessions, and global All-Chat persistence.
// Uses PostgreSQL when DATABASE_URL is configured (shared across all web/ws pods via
// LISTEN/NOTIFY), with an in-memory fallback for local dev and unit tests.
import crypto from 'node:crypto';
import pg from 'pg';

const CHAT_CHANNEL = 'horizon_chat';
const MAX_CHAT_HISTORY = 50;
const SESSION_DAYS = 30;

export function sanitizeDriverName(raw, fallback = 'Driver') {
  const clean = String(raw ?? '')
    .replace(/[^\w .\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return clean || fallback;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function toPlayerDto(row) {
  if (!row) return null;
  return {
    id: row.id,
    authType: row.auth_type,
    name: row.name,
    email: row.email || null,
    avatarUrl: row.avatar_url || null,
    saveData: row.save_data || null,
  };
}

class MemoryStore {
  constructor() {
    this.players = new Map();
    this.byGoogleSub = new Map();
    this.sessions = new Map();
    this.chat = [];
    this.chatSeq = 0;
    this.listeners = new Set();
  }

  async init() {}

  async createSession(playerId) {
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(hashToken(token), {
      playerId,
      expiresAt: Date.now() + SESSION_DAYS * 86400 * 1000,
    });
    return token;
  }

  async getPlayerBySessionToken(token) {
    if (!token) return null;
    const sess = this.sessions.get(hashToken(token));
    if (!sess || sess.expiresAt < Date.now()) return null;
    const row = this.players.get(sess.playerId);
    if (!row) return null;
    row.last_seen_at = new Date().toISOString();
    return toPlayerDto(row);
  }

  async deleteSession(token) {
    if (token) this.sessions.delete(hashToken(token));
  }

  async createOrUpdateGuest({ currentPlayer, name, saveData }) {
    const cleanName = sanitizeDriverName(name, 'Driver');
    if (currentPlayer && currentPlayer.authType === 'guest') {
      const existing = this.players.get(currentPlayer.id);
      if (existing) {
        existing.name = cleanName;
        if (saveData && typeof saveData === 'object') existing.save_data = { ...saveData, name: cleanName };
        existing.updated_at = new Date().toISOString();
        existing.last_seen_at = existing.updated_at;
        return { player: toPlayerDto(existing), sessionToken: null };
      }
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const row = {
      id,
      auth_type: 'guest',
      google_sub: null,
      email: null,
      avatar_url: null,
      name: cleanName,
      save_data: saveData && typeof saveData === 'object' ? { ...saveData, name: cleanName } : null,
      created_at: now,
      updated_at: now,
      last_seen_at: now,
    };
    this.players.set(id, row);
    const sessionToken = await this.createSession(id);
    return { player: toPlayerDto(row), sessionToken };
  }

  async upsertGooglePlayer({ currentPlayer, sub, email, avatarUrl, defaultName, saveData }) {
    const cleanDefault = sanitizeDriverName(defaultName, 'Driver');
    const existingId = this.byGoogleSub.get(sub);
    if (existingId && this.players.has(existingId)) {
      const row = this.players.get(existingId);
      row.email = email || row.email;
      row.avatar_url = avatarUrl || row.avatar_url;
      if (!row.save_data && saveData && typeof saveData === 'object') row.save_data = saveData;
      row.last_seen_at = new Date().toISOString();
      row.updated_at = row.last_seen_at;
      const sessionToken = await this.createSession(row.id);
      return { player: toPlayerDto(row), sessionToken };
    }
    if (currentPlayer && currentPlayer.authType === 'guest' && this.players.has(currentPlayer.id)) {
      const row = this.players.get(currentPlayer.id);
      row.auth_type = 'google';
      row.google_sub = sub;
      row.email = email || null;
      row.avatar_url = avatarUrl || null;
      if (!row.name) row.name = cleanDefault;
      if (!row.save_data && saveData && typeof saveData === 'object') row.save_data = saveData;
      row.updated_at = new Date().toISOString();
      row.last_seen_at = row.updated_at;
      this.byGoogleSub.set(sub, row.id);
      return { player: toPlayerDto(row), sessionToken: null };
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const row = {
      id,
      auth_type: 'google',
      google_sub: sub,
      email: email || null,
      avatar_url: avatarUrl || null,
      name: cleanDefault,
      save_data: saveData && typeof saveData === 'object' ? { ...saveData, name: cleanDefault } : null,
      created_at: now,
      updated_at: now,
      last_seen_at: now,
    };
    this.players.set(id, row);
    this.byGoogleSub.set(sub, id);
    const sessionToken = await this.createSession(id);
    return { player: toPlayerDto(row), sessionToken };
  }

  async updatePlayerSave(playerId, { name, saveData }) {
    const row = this.players.get(playerId);
    if (!row) return null;
    if (name) row.name = sanitizeDriverName(name, row.name);
    if (saveData && typeof saveData === 'object') row.save_data = saveData;
    row.updated_at = new Date().toISOString();
    row.last_seen_at = row.updated_at;
    return toPlayerDto(row);
  }

  async insertChatMessage({ playerId = null, senderName, authType = 'guest', worldId = 1, channel = 'all', message }) {
    const entry = {
      id: ++this.chatSeq,
      playerId,
      name: sanitizeDriverName(senderName, 'Driver'),
      authType: authType === 'google' ? 'google' : 'guest',
      world: Number(worldId) || 1,
      channel: channel || 'all',
      m: String(message || '').slice(0, 160),
      ts: Date.now(),
    };
    this.chat.push(entry);
    if (this.chat.length > MAX_CHAT_HISTORY) this.chat.shift();
    for (const fn of this.listeners) fn(entry);
    return entry;
  }

  async getRecentChat(limit = 40) {
    return this.chat.slice(-Math.min(limit, MAX_CHAT_HISTORY));
  }

  subscribeChat(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async close() {}
}

class PostgresStore {
  constructor(connectionString) {
    this.connectionString = connectionString;
    this.pool = new pg.Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30000,
    });
    this.listeners = new Set();
    this.listenClient = null;
    this.listenStarted = false;
    this.closed = false;
    this.readyPromise = null;
  }

  async init() {
    if (!this.readyPromise) {
      this.readyPromise = this._migrate().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  async _migrate() {
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(7469102)');
      await client.query(`
        CREATE TABLE IF NOT EXISTS players (
          id UUID PRIMARY KEY,
          auth_type TEXT NOT NULL CHECK (auth_type IN ('guest', 'google')),
          google_sub TEXT UNIQUE,
          email TEXT,
          avatar_url TEXT,
          name TEXT NOT NULL,
          save_data JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_players_google_sub ON players (google_sub) WHERE google_sub IS NOT NULL;
        CREATE TABLE IF NOT EXISTS player_sessions (
          token_hash TEXT PRIMARY KEY,
          player_id UUID NOT NULL REFERENCES players(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_player_sessions_player ON player_sessions (player_id);
        CREATE TABLE IF NOT EXISTS chat_messages (
          id BIGSERIAL PRIMARY KEY,
          player_id UUID REFERENCES players(id) ON DELETE SET NULL,
          sender_name TEXT NOT NULL,
          auth_type TEXT NOT NULL DEFAULT 'guest',
          world_id INTEGER NOT NULL DEFAULT 1,
          channel TEXT NOT NULL DEFAULT 'all',
          message TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_chat_messages_created ON chat_messages (id DESC);
      `);
    } finally {
      await client.query('SELECT pg_advisory_unlock(7469102)').catch(() => {});
      client.release();
    }
  }

  async createSession(playerId) {
    await this.init();
    const token = crypto.randomBytes(32).toString('hex');
    await this.pool.query(
      `INSERT INTO player_sessions (token_hash, player_id, expires_at)
       VALUES ($1, $2, NOW() + ($3 || ' days')::INTERVAL)`,
      [hashToken(token), playerId, String(SESSION_DAYS)]
    );
    return token;
  }

  async getPlayerBySessionToken(token) {
    if (!token) return null;
    await this.init();
    const res = await this.pool.query(
      `SELECT p.*
       FROM player_sessions s
       JOIN players p ON p.id = s.player_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [hashToken(token)]
    );
    const row = res.rows[0];
    if (!row) return null;
    this.pool.query('UPDATE players SET last_seen_at = NOW() WHERE id = $1', [row.id]).catch(() => {});
    return toPlayerDto(row);
  }

  async deleteSession(token) {
    if (!token) return;
    await this.init();
    await this.pool.query('DELETE FROM player_sessions WHERE token_hash = $1', [hashToken(token)]);
  }

  async createOrUpdateGuest({ currentPlayer, name, saveData }) {
    await this.init();
    const cleanName = sanitizeDriverName(name, 'Driver');
    const nextSave = saveData && typeof saveData === 'object' ? { ...saveData, name: cleanName } : null;
    if (currentPlayer && currentPlayer.authType === 'guest') {
      const res = await this.pool.query(
        `UPDATE players
         SET name = $2,
             save_data = COALESCE($3::jsonb, save_data),
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [currentPlayer.id, cleanName, nextSave ? JSON.stringify(nextSave) : null]
      );
      if (res.rows[0]) return { player: toPlayerDto(res.rows[0]), sessionToken: null };
    }
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO players (id, auth_type, name, save_data)
       VALUES ($1, 'guest', $2, $3::jsonb)
       RETURNING *`,
      [id, cleanName, nextSave ? JSON.stringify(nextSave) : null]
    );
    const sessionToken = await this.createSession(id);
    return { player: toPlayerDto(res.rows[0]), sessionToken };
  }

  async upsertGooglePlayer({ currentPlayer, sub, email, avatarUrl, defaultName, saveData }) {
    await this.init();
    const cleanDefault = sanitizeDriverName(defaultName, 'Driver');
    const existing = await this.pool.query('SELECT * FROM players WHERE google_sub = $1', [sub]);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      const updated = await this.pool.query(
        `UPDATE players
         SET email = COALESCE($2, email),
             avatar_url = COALESCE($3, avatar_url),
             save_data = COALESCE(save_data, $4::jsonb),
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, email || null, avatarUrl || null, saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null]
      );
      const sessionToken = await this.createSession(row.id);
      return { player: toPlayerDto(updated.rows[0]), sessionToken };
    }
    if (currentPlayer && currentPlayer.authType === 'guest') {
      const upgraded = await this.pool.query(
        `UPDATE players
         SET auth_type = 'google',
             google_sub = $2,
             email = $3,
             avatar_url = $4,
             name = COALESCE(NULLIF(name, ''), $5),
             save_data = COALESCE(save_data, $6::jsonb),
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          currentPlayer.id,
          sub,
          email || null,
          avatarUrl || null,
          cleanDefault,
          saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null,
        ]
      );
      if (upgraded.rows[0]) {
        return { player: toPlayerDto(upgraded.rows[0]), sessionToken: null };
      }
    }
    const id = crypto.randomUUID();
    const nextSave = saveData && typeof saveData === 'object' ? { ...saveData, name: cleanDefault } : null;
    const inserted = await this.pool.query(
      `INSERT INTO players (id, auth_type, google_sub, email, avatar_url, name, save_data)
       VALUES ($1, 'google', $2, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [id, sub, email || null, avatarUrl || null, cleanDefault, nextSave ? JSON.stringify(nextSave) : null]
    );
    const sessionToken = await this.createSession(id);
    return { player: toPlayerDto(inserted.rows[0]), sessionToken };
  }

  async updatePlayerSave(playerId, { name, saveData }) {
    await this.init();
    const cleanName = name ? sanitizeDriverName(name, '') : '';
    const res = await this.pool.query(
      `UPDATE players
       SET name = COALESCE(NULLIF($2, ''), name),
           save_data = COALESCE($3::jsonb, save_data),
           updated_at = NOW(),
           last_seen_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [playerId, cleanName, saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null]
    );
    return toPlayerDto(res.rows[0]);
  }

  async insertChatMessage({ playerId = null, senderName, authType = 'guest', worldId = 1, channel = 'all', message }) {
    await this.init();
    const cleanName = sanitizeDriverName(senderName, 'Driver');
    const cleanMsg = String(message || '').slice(0, 160);
    const res = await this.pool.query(
      `INSERT INTO chat_messages (player_id, sender_name, auth_type, world_id, channel, message)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, player_id, sender_name, auth_type, world_id, channel, message, EXTRACT(EPOCH FROM created_at) * 1000 AS ts`,
      [playerId || null, cleanName, authType === 'google' ? 'google' : 'guest', Number(worldId) || 1, channel || 'all', cleanMsg]
    );
    const row = res.rows[0];
    const entry = {
      id: Number(row.id),
      playerId: row.player_id || null,
      name: row.sender_name,
      authType: row.auth_type,
      world: Number(row.world_id),
      channel: row.channel,
      m: row.message,
      ts: Math.round(Number(row.ts)),
    };
    await this.pool.query('SELECT pg_notify($1, $2)', [CHAT_CHANNEL, JSON.stringify(entry)]);
    return entry;
  }

  async getRecentChat(limit = 40) {
    await this.init();
    const lim = Math.min(Math.max(1, Number(limit) || 40), MAX_CHAT_HISTORY);
    const res = await this.pool.query(
      `SELECT id, player_id, sender_name, auth_type, world_id, channel, message, EXTRACT(EPOCH FROM created_at) * 1000 AS ts
       FROM chat_messages
       ORDER BY id DESC
       LIMIT $1`,
      [lim]
    );
    return res.rows.reverse().map((row) => ({
      id: Number(row.id),
      playerId: row.player_id || null,
      name: row.sender_name,
      authType: row.auth_type,
      world: Number(row.world_id),
      channel: row.channel,
      m: row.message,
      ts: Math.round(Number(row.ts)),
    }));
  }

  subscribeChat(fn) {
    this.listeners.add(fn);
    if (!this.listenStarted) {
      this.listenStarted = true;
      this._startListenLoop();
    }
    return () => this.listeners.delete(fn);
  }

  async _startListenLoop() {
    while (!this.closed) {
      const client = new pg.Client({ connectionString: this.connectionString });
      this.listenClient = client;
      try {
        await this.init();
        await client.connect();
        client.on('notification', (msg) => {
          if (msg.channel !== CHAT_CHANNEL || !msg.payload) return;
          try {
            const payload = JSON.parse(msg.payload);
            for (const fn of this.listeners) fn(payload);
          } catch {}
        });
        await client.query(`LISTEN ${CHAT_CHANNEL}`);
        await new Promise((resolve) => {
          client.once('end', resolve);
          client.once('error', resolve);
        });
      } catch (err) {
        if (!this.closed) console.warn('[db] chat listener reconnect:', err.message);
      } finally {
        this.listenClient = null;
        await client.end().catch(() => {});
      }
      if (!this.closed) await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async close() {
    this.closed = true;
    if (this.listenClient) await this.listenClient.end().catch(() => {});
    await this.pool.end().catch(() => {});
  }
}

let sharedDb = null;

export function createDb(connectionString = process.env.DATABASE_URL) {
  return connectionString ? new PostgresStore(connectionString) : new MemoryStore();
}

export function getDb() {
  if (!sharedDb) sharedDb = createDb();
  return sharedDb;
}
