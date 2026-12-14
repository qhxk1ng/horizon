// Player accounts, sessions, and global All-Chat persistence.
// Uses PostgreSQL when DATABASE_URL is configured (shared across all web/ws pods via
// LISTEN/NOTIFY), with an in-memory fallback for local dev and unit tests.
import crypto from 'node:crypto';
import pg from 'pg';

const CHAT_CHANNEL = 'horizon_chat';
const MAX_CHAT_HISTORY = 50;
const SESSION_DAYS = 30;
const RESERVED_USERNAMES = new Set(['admin', 'horizon admin', 'grok', 'kelvin', 'rudolf', 'claude', 'marky']);

export function isReservedUsername(name) {
  const clean = sanitizeDriverName(name, '');
  return Boolean(clean && RESERVED_USERNAMES.has(clean.toLowerCase()));
}

export class UsernameTakenError extends Error {
  constructor(message = 'That username is already taken. Please choose another.') {
    super(message);
    this.status = 409;
  }
}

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
  const emailHandle = typeof row.email === 'string' ? sanitizeDriverName(row.email.split('@')[0], '') : '';
  return {
    id: row.id,
    authType: row.auth_type,
    name: row.name,
    needsUsername: Boolean(row.needs_username),
    suggestedName: row.needs_username ? emailHandle : '',
    email: row.email || null,
    emailVerified: Boolean(row.email_verified),
    avatarUrl: row.avatar_url || null,
    saveData: row.save_data || null,
  };
}

function toAdminPlayerSummary(row) {
  const s = row.save_data && typeof row.save_data === 'object' ? row.save_data : {};
  const garage = Array.isArray(s.garage) ? s.garage : [];
  const curIdx = typeof s.current === 'number' ? s.current : 0;
  const curCar = garage[curIdx]?.id || garage[0]?.id || null;
  const stats = s.stats && typeof s.stats === 'object' ? s.stats : {};
  return {
    id: row.id,
    authType: row.auth_type,
    name: row.name,
    email: row.email || null,
    avatarUrl: row.avatar_url || null,
    level: Number(s.level) || 1,
    xp: Number(s.xp) || 0,
    credits: typeof s.credits === 'number' ? s.credits : 45000,
    carsCount: garage.length,
    currentCar: curCar,
    garage: garage.map((g) => ({ id: g.id, color: g.paint?.color || null, finish: g.paint?.finish || null })),
    racesDone: Number(stats.racesDone) || 0,
    racesWon: Number(stats.racesWon) || 0,
    distance: Math.round(Number(stats.distance) || 0),
    topSpeed: Math.round(Number(stats.topSpeed) || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: row.last_seen_at,
  };
}

class MemoryStore {
  constructor() {
    this.players = new Map();
    this.byGoogleSub = new Map();
    this.sessions = new Map();
    this.presence = new Map();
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

  async isUsernameAvailable(name, excludePlayerId = null, { allowReserved = false } = {}) {
    const clean = sanitizeDriverName(name, '');
    if (!clean || clean.length < 2) return false;
    const lower = clean.toLowerCase();
    if (!allowReserved && RESERVED_USERNAMES.has(lower)) return false;
    for (const row of this.players.values()) {
      if (excludePlayerId && row.id === excludePlayerId) continue;
      if (row.name && row.name.toLowerCase() === lower) return false;
    }
    return true;
  }

  async createOrUpdateGuest({ currentPlayer, name, saveData }) {
    const cleanName = sanitizeDriverName(name, '');
    if (cleanName.length < 2) throw new Error('Username must be at least 2 characters.');
    if (isReservedUsername(cleanName)) throw new UsernameTakenError('That username is reserved.');
    const excludeId = currentPlayer && currentPlayer.authType === 'guest' ? currentPlayer.id : null;
    if (!(await this.isUsernameAvailable(cleanName, excludeId))) {
      throw new UsernameTakenError();
    }
    if (currentPlayer && currentPlayer.authType === 'guest') {
      const existing = this.players.get(currentPlayer.id);
      if (existing) {
        existing.name = cleanName;
        existing.needs_username = false;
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
      email_verified: false,
      avatar_url: null,
      name: cleanName,
      needs_username: false,
      save_data: saveData && typeof saveData === 'object' ? { ...saveData, name: cleanName } : null,
      created_at: now,
      updated_at: now,
      last_seen_at: now,
    };
    this.players.set(id, row);
    const sessionToken = await this.createSession(id);
    return { player: toPlayerDto(row), sessionToken };
  }

  async upsertGooglePlayer({ currentPlayer, sub, email, emailVerified = false, avatarUrl, defaultName, saveData }) {
    const cleanDefault = sanitizeDriverName(defaultName, '');
    const existingId = this.byGoogleSub.get(sub);
    if (existingId && this.players.has(existingId)) {
      const row = this.players.get(existingId);
      row.email = email || row.email;
      row.email_verified = Boolean(emailVerified);
      row.avatar_url = avatarUrl || row.avatar_url;
      if (!row.save_data && saveData && typeof saveData === 'object') row.save_data = saveData;
      row.last_seen_at = new Date().toISOString();
      row.updated_at = row.last_seen_at;
      const sessionToken = await this.createSession(row.id);
      const dto = toPlayerDto(row);
      if (dto.needsUsername && cleanDefault) dto.suggestedName = cleanDefault;
      return { player: dto, sessionToken };
    }
    if (currentPlayer && currentPlayer.authType === 'guest' && this.players.has(currentPlayer.id)) {
      const row = this.players.get(currentPlayer.id);
      const needsPick = !row.name || /^Driver\d{4}$/i.test(row.name);
      row.auth_type = 'google';
      row.google_sub = sub;
      row.email = email || null;
      row.email_verified = Boolean(emailVerified);
      row.avatar_url = avatarUrl || null;
      if (needsPick) row.name = '';
      row.needs_username = needsPick;
      if (!row.save_data && saveData && typeof saveData === 'object') {
        row.save_data = needsPick ? { ...saveData, name: '' } : saveData;
      } else if (needsPick && row.save_data && typeof row.save_data === 'object') {
        row.save_data = { ...row.save_data, name: '' };
      }
      row.updated_at = new Date().toISOString();
      row.last_seen_at = row.updated_at;
      this.byGoogleSub.set(sub, row.id);
      const dto = toPlayerDto(row);
      if (dto.needsUsername && cleanDefault) dto.suggestedName = cleanDefault;
      return { player: dto, sessionToken: null };
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const row = {
      id,
      auth_type: 'google',
      google_sub: sub,
      email: email || null,
      email_verified: Boolean(emailVerified),
      avatar_url: avatarUrl || null,
      name: '',
      needs_username: true,
      save_data: saveData && typeof saveData === 'object' ? { ...saveData, name: '' } : null,
      created_at: now,
      updated_at: now,
      last_seen_at: now,
    };
    this.players.set(id, row);
    this.byGoogleSub.set(sub, id);
    const sessionToken = await this.createSession(id);
    const dto = toPlayerDto(row);
    if (cleanDefault) dto.suggestedName = cleanDefault;
    return { player: dto, sessionToken };
  }

  async setUsername(playerId, name, { allowReserved = false } = {}) {
    const cleanName = sanitizeDriverName(name, '');
    if (cleanName.length < 2) throw new Error('Username must be at least 2 characters.');
    if (!allowReserved && isReservedUsername(cleanName)) {
      throw new UsernameTakenError('That username is reserved.');
    }
    const row = this.players.get(playerId);
    if (!row) return null;
    if (!(await this.isUsernameAvailable(cleanName, playerId, { allowReserved }))) {
      throw new UsernameTakenError();
    }
    row.name = cleanName;
    row.needs_username = false;
    if (row.save_data && typeof row.save_data === 'object') row.save_data = { ...row.save_data, name: cleanName };
    row.updated_at = new Date().toISOString();
    row.last_seen_at = row.updated_at;
    return toPlayerDto(row);
  }

  async updatePlayerSave(playerId, { saveData }) {
    const row = this.players.get(playerId);
    if (!row) return null;
    if (saveData && typeof saveData === 'object') row.save_data = { ...saveData, name: row.name || saveData.name || '' };
    row.updated_at = new Date().toISOString();
    row.last_seen_at = row.updated_at;
    return toPlayerDto(row);
  }

  async insertChatMessage({ playerId = null, senderName, authType = 'guest', worldId = 1, channel = 'all', message }) {
    const validAuth = ['google', 'admin'].includes(authType) ? authType : 'guest';
    const entry = {
      id: ++this.chatSeq,
      playerId,
      name: sanitizeDriverName(senderName, 'Driver'),
      authType: validAuth,
      world: Number(worldId) || 1,
      channel: channel || 'all',
      m: String(message || '').slice(0, 160),
      ts: Date.now(),
    };
    this.chat.push(entry);
    if (this.chat.length > 1000) this.chat.shift();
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

  _presenceKey({ podId, worldId, socketId }) {
    return `${podId}:${worldId}:${socketId}`;
  }

  async upsertPresence({ podId, socketId, playerId = null, name, authType = 'guest', worldId = 1, car = 'gt3', paint = '#ff2d87' }) {
    const key = this._presenceKey({ podId, worldId, socketId });
    const prev = this.presence.get(key);
    const now = new Date().toISOString();
    this.presence.set(key, {
      podId,
      socketId,
      playerId: playerId || null,
      name: sanitizeDriverName(name, 'Driver'),
      authType: ['google', 'admin'].includes(authType) ? authType : 'guest',
      worldId: Number(worldId) || 1,
      car: String(car || 'gt3'),
      paint: String(paint || '#ff2d87'),
      connectedAt: prev?.connectedAt || now,
      lastSeenAt: now,
    });
  }

  async removePresence({ podId, worldId, socketId }) {
    this.presence.delete(this._presenceKey({ podId, worldId, socketId }));
  }

  async heartbeatPresence(podId, activePairs) {
    const valid = new Set(activePairs.map(([w, s]) => `${podId}:${w}:${s}`));
    const now = new Date().toISOString();
    for (const [k, v] of this.presence) {
      if (v.podId !== podId) continue;
      if (valid.has(k)) v.lastSeenAt = now;
      else this.presence.delete(k);
    }
  }

  async clearPodPresence(podId) {
    for (const [k, v] of this.presence) {
      if (v.podId === podId) this.presence.delete(k);
    }
  }

  async getAdminOverview() {
    const now = Date.now();
    const dayAgo = now - 24 * 3600 * 1000;
    const weekAgo = now - 7 * 24 * 3600 * 1000;
    const onlineUsers = [...this.presence.values()]
      .filter((p) => now - Date.parse(p.lastSeenAt) < 45000)
      .sort((a, b) => Date.parse(b.connectedAt) - Date.parse(a.connectedAt));
    const allPlayers = [...this.players.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return {
      onlineCount: onlineUsers.length,
      totalPlayers: allPlayers.length,
      googlePlayers: allPlayers.filter((p) => p.auth_type === 'google').length,
      guestPlayers: allPlayers.filter((p) => p.auth_type === 'guest').length,
      newUsers24h: allPlayers.filter((p) => Date.parse(p.created_at) >= dayAgo).length,
      newUsers7d: allPlayers.filter((p) => Date.parse(p.created_at) >= weekAgo).length,
      totalMessages: this.chat.length,
      messages24h: this.chat.filter((m) => m.ts >= dayAgo).length,
      onlineUsers,
      newUsers: allPlayers.slice(0, 20).map(toAdminPlayerSummary),
    };
  }

  async listAdminPlayers({ q = '', filter = 'all', limit = 50, offset = 0 } = {}) {
    const query = String(q || '').trim().toLowerCase();
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    let rows = [...this.players.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (filter === 'google' || filter === 'guest') rows = rows.filter((p) => p.auth_type === filter);
    else if (filter === 'new24h') rows = rows.filter((p) => Date.parse(p.created_at) >= dayAgo);
    if (query) {
      rows = rows.filter((p) => (p.name || '').toLowerCase().includes(query) || (p.email || '').toLowerCase().includes(query));
    }
    const total = rows.length;
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    return { total, limit: lim, offset: off, players: rows.slice(off, off + lim).map(toAdminPlayerSummary) };
  }

  async deletePlayer(playerId) {
    const row = this.players.get(playerId);
    if (!row) return false;
    if (row.google_sub) this.byGoogleSub.delete(row.google_sub);
    this.players.delete(playerId);
    for (const [k, s] of this.sessions) if (s.playerId === playerId) this.sessions.delete(k);
    for (const [k, p] of this.presence) if (p.playerId === playerId) this.presence.delete(k);
    return true;
  }

  async listAdminChat({ q = '', authType = 'all', worldId = null, limit = 100, offset = 0 } = {}) {
    const query = String(q || '').trim().toLowerCase();
    let rows = [...this.chat].reverse();
    if (['google', 'guest', 'admin'].includes(authType)) rows = rows.filter((m) => m.authType === authType);
    if (worldId !== null && worldId !== '' && Number.isFinite(Number(worldId))) rows = rows.filter((m) => m.world === Number(worldId));
    if (query) rows = rows.filter((m) => (m.name || '').toLowerCase().includes(query) || (m.m || '').toLowerCase().includes(query));
    const total = rows.length;
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    return { total, limit: lim, offset: off, messages: rows.slice(off, off + lim) };
  }

  async deleteChatMessage(messageId) {
    const idNum = Number(messageId);
    const idx = this.chat.findIndex((m) => m.id === idNum);
    if (idx < 0) return false;
    this.chat.splice(idx, 1);
    return true;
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
          email_verified BOOLEAN NOT NULL DEFAULT FALSE,
          avatar_url TEXT,
          name TEXT NOT NULL,
          needs_username BOOLEAN NOT NULL DEFAULT FALSE,
          save_data JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE players ADD COLUMN IF NOT EXISTS needs_username BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE players ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
        UPDATE players
        SET email_verified = TRUE
        WHERE auth_type = 'google'
          AND email_verified = FALSE
          AND LOWER(COALESCE(email, '')) LIKE '%@gmail.com';
        CREATE INDEX IF NOT EXISTS idx_players_google_sub ON players (google_sub) WHERE google_sub IS NOT NULL;
        WITH dupes AS (
          SELECT id, name, ROW_NUMBER() OVER (PARTITION BY LOWER(name) ORDER BY created_at ASC, id ASC) AS rn
          FROM players
          WHERE name <> ''
        )
        UPDATE players p
        SET name = LEFT(dupes.name, GREATEST(1, 16 - LENGTH(dupes.rn::text))) || dupes.rn::text
        FROM dupes
        WHERE p.id = dupes.id AND dupes.rn > 1;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_players_name_lower ON players (LOWER(name)) WHERE name <> '';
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
        CREATE TABLE IF NOT EXISTS online_presence (
          pod_id TEXT NOT NULL,
          world_id INTEGER NOT NULL,
          socket_id INTEGER NOT NULL,
          player_id UUID REFERENCES players(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          auth_type TEXT NOT NULL DEFAULT 'guest',
          car TEXT NOT NULL DEFAULT 'gt3',
          paint TEXT NOT NULL DEFAULT '#ff2d87',
          connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (pod_id, world_id, socket_id)
        );
        CREATE INDEX IF NOT EXISTS idx_online_presence_seen ON online_presence (last_seen_at DESC);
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

  async isUsernameAvailable(name, excludePlayerId = null, { allowReserved = false } = {}) {
    await this.init();
    const clean = sanitizeDriverName(name, '');
    if (!clean || clean.length < 2) return false;
    if (!allowReserved && isReservedUsername(clean)) return false;
    const res = await this.pool.query(
      `SELECT 1 FROM players WHERE LOWER(name) = LOWER($1) AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`,
      [clean, excludePlayerId || null]
    );
    return res.rowCount === 0;
  }

  async createOrUpdateGuest({ currentPlayer, name, saveData }) {
    await this.init();
    const cleanName = sanitizeDriverName(name, '');
    if (cleanName.length < 2) throw new Error('Username must be at least 2 characters.');
    if (isReservedUsername(cleanName)) throw new UsernameTakenError('That username is reserved.');
    const nextSave = saveData && typeof saveData === 'object' ? { ...saveData, name: cleanName } : null;
    try {
      if (currentPlayer && currentPlayer.authType === 'guest') {
        const res = await this.pool.query(
          `UPDATE players
           SET name = $2,
               needs_username = FALSE,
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
        `INSERT INTO players (id, auth_type, name, needs_username, save_data)
         VALUES ($1, 'guest', $2, FALSE, $3::jsonb)
         RETURNING *`,
        [id, cleanName, nextSave ? JSON.stringify(nextSave) : null]
      );
      const sessionToken = await this.createSession(id);
      return { player: toPlayerDto(res.rows[0]), sessionToken };
    } catch (err) {
      if (err?.code === '23505') throw new UsernameTakenError();
      throw err;
    }
  }

  async upsertGooglePlayer({ currentPlayer, sub, email, emailVerified = false, avatarUrl, defaultName, saveData }) {
    await this.init();
    const cleanDefault = sanitizeDriverName(defaultName, '');
    const existing = await this.pool.query('SELECT * FROM players WHERE google_sub = $1', [sub]);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      const updated = await this.pool.query(
        `UPDATE players
         SET email = COALESCE($2, email),
             email_verified = $3,
             avatar_url = COALESCE($4, avatar_url),
             save_data = COALESCE(save_data, $5::jsonb),
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, email || null, Boolean(emailVerified), avatarUrl || null, saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null]
      );
      const sessionToken = await this.createSession(row.id);
      const dto = toPlayerDto(updated.rows[0]);
      if (dto.needsUsername && cleanDefault) dto.suggestedName = cleanDefault;
      return { player: dto, sessionToken };
    }
    if (currentPlayer && currentPlayer.authType === 'guest') {
      const upgraded = await this.pool.query(
        `UPDATE players
         SET auth_type = 'google',
             google_sub = $2,
             email = $3,
             email_verified = $4,
             avatar_url = $5,
             needs_username = (name = '' OR name ~* '^Driver[0-9]{4}$'),
             name = CASE WHEN (name = '' OR name ~* '^Driver[0-9]{4}$') THEN '' ELSE name END,
             save_data = CASE
               WHEN COALESCE(save_data, $6::jsonb) IS NULL THEN NULL
               WHEN (name = '' OR name ~* '^Driver[0-9]{4}$') THEN jsonb_set(COALESCE(save_data, $6::jsonb), '{name}', '""'::jsonb, true)
               ELSE COALESCE(save_data, $6::jsonb)
             END,
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          currentPlayer.id,
          sub,
          email || null,
          Boolean(emailVerified),
          avatarUrl || null,
          saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null,
        ]
      );
      if (upgraded.rows[0]) {
        const dto = toPlayerDto(upgraded.rows[0]);
        if (dto.needsUsername && cleanDefault) dto.suggestedName = cleanDefault;
        return { player: dto, sessionToken: null };
      }
    }
    const id = crypto.randomUUID();
    const nextSave = saveData && typeof saveData === 'object' ? { ...saveData, name: '' } : null;
    const inserted = await this.pool.query(
      `INSERT INTO players (id, auth_type, google_sub, email, email_verified, avatar_url, name, needs_username, save_data)
       VALUES ($1, 'google', $2, $3, $4, $5, '', TRUE, $6::jsonb)
       RETURNING *`,
      [id, sub, email || null, Boolean(emailVerified), avatarUrl || null, nextSave ? JSON.stringify(nextSave) : null]
    );
    const sessionToken = await this.createSession(id);
    const dto = toPlayerDto(inserted.rows[0]);
    if (cleanDefault) dto.suggestedName = cleanDefault;
    return { player: dto, sessionToken };
  }

  async setUsername(playerId, name, { allowReserved = false } = {}) {
    await this.init();
    const cleanName = sanitizeDriverName(name, '');
    if (cleanName.length < 2) throw new Error('Username must be at least 2 characters.');
    if (!allowReserved && isReservedUsername(cleanName)) {
      throw new UsernameTakenError('That username is reserved.');
    }
    try {
      const res = await this.pool.query(
        `UPDATE players
         SET name = $2,
             needs_username = FALSE,
             save_data = CASE
               WHEN save_data IS NULL THEN NULL
               ELSE jsonb_set(save_data, '{name}', to_jsonb($2::text), true)
             END,
             updated_at = NOW(),
             last_seen_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [playerId, cleanName]
      );
      return toPlayerDto(res.rows[0]);
    } catch (err) {
      if (err?.code === '23505') throw new UsernameTakenError();
      throw err;
    }
  }

  async updatePlayerSave(playerId, { saveData }) {
    await this.init();
    const res = await this.pool.query(
      `UPDATE players
       SET save_data = COALESCE($2::jsonb, save_data),
           updated_at = NOW(),
           last_seen_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [playerId, saveData && typeof saveData === 'object' ? JSON.stringify(saveData) : null]
    );
    return toPlayerDto(res.rows[0]);
  }

  async insertChatMessage({ playerId = null, senderName, authType = 'guest', worldId = 1, channel = 'all', message }) {
    await this.init();
    const cleanName = sanitizeDriverName(senderName, 'Driver');
    const validAuth = ['google', 'admin'].includes(authType) ? authType : 'guest';
    const cleanMsg = String(message || '').slice(0, 160);
    const res = await this.pool.query(
      `INSERT INTO chat_messages (player_id, sender_name, auth_type, world_id, channel, message)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, player_id, sender_name, auth_type, world_id, channel, message, EXTRACT(EPOCH FROM created_at) * 1000 AS ts`,
      [playerId || null, cleanName, validAuth, Number(worldId) || 1, channel || 'all', cleanMsg]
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

  async upsertPresence({ podId, socketId, playerId = null, name, authType = 'guest', worldId = 1, car = 'gt3', paint = '#ff2d87' }) {
    await this.init();
    const validAuth = ['google', 'admin'].includes(authType) ? authType : 'guest';
    await this.pool.query(
      `INSERT INTO online_presence (pod_id, world_id, socket_id, player_id, name, auth_type, car, paint, connected_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
       ON CONFLICT (pod_id, world_id, socket_id)
       DO UPDATE SET
         player_id = EXCLUDED.player_id,
         name = EXCLUDED.name,
         auth_type = EXCLUDED.auth_type,
         car = EXCLUDED.car,
         paint = EXCLUDED.paint,
         last_seen_at = NOW()`,
      [podId, Number(worldId) || 1, Number(socketId) || 0, playerId || null, sanitizeDriverName(name, 'Driver'), validAuth, String(car || 'gt3'), String(paint || '#ff2d87')]
    );
  }

  async removePresence({ podId, worldId, socketId }) {
    await this.init();
    await this.pool.query('DELETE FROM online_presence WHERE pod_id = $1 AND world_id = $2 AND socket_id = $3', [podId, Number(worldId) || 1, Number(socketId) || 0]);
  }

  async heartbeatPresence(podId, activePairs) {
    await this.init();
    if (!activePairs.length) {
      await this.clearPodPresence(podId);
      return;
    }
    const keys = activePairs.map(([w, s]) => `${Number(w)}:${Number(s)}`);
    await this.pool.query(
      `DELETE FROM online_presence
       WHERE pod_id = $1 AND NOT ((world_id::text || ':' || socket_id::text) = ANY($2::text[]))`,
      [podId, keys]
    );
    await this.pool.query(
      `UPDATE online_presence
       SET last_seen_at = NOW()
       WHERE pod_id = $1 AND (world_id::text || ':' || socket_id::text) = ANY($2::text[])`,
      [podId, keys]
    );
  }

  async clearPodPresence(podId) {
    await this.init();
    await this.pool.query('DELETE FROM online_presence WHERE pod_id = $1', [podId]);
  }

  async getAdminOverview() {
    await this.init();
    const [countsRes, onlineRes, newRes] = await Promise.all([
      this.pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM online_presence WHERE last_seen_at > NOW() - INTERVAL '45 seconds') AS online_count,
          (SELECT COUNT(*)::int FROM players) AS total_players,
          (SELECT COUNT(*)::int FROM players WHERE auth_type = 'google') AS google_players,
          (SELECT COUNT(*)::int FROM players WHERE auth_type = 'guest') AS guest_players,
          (SELECT COUNT(*)::int FROM players WHERE created_at >= NOW() - INTERVAL '24 hours') AS new_users_24h,
          (SELECT COUNT(*)::int FROM players WHERE created_at >= NOW() - INTERVAL '7 days') AS new_users_7d,
          (SELECT COUNT(*)::int FROM chat_messages) AS total_messages,
          (SELECT COUNT(*)::int FROM chat_messages WHERE created_at >= NOW() - INTERVAL '24 hours') AS messages_24h
      `),
      this.pool.query(`
        SELECT pod_id, world_id, socket_id, player_id, name, auth_type, car, paint, connected_at, last_seen_at
        FROM online_presence
        WHERE last_seen_at > NOW() - INTERVAL '45 seconds'
        ORDER BY connected_at DESC
      `),
      this.pool.query(`
        SELECT * FROM players
        ORDER BY created_at DESC
        LIMIT 20
      `),
    ]);
    const c = countsRes.rows[0] || {};
    return {
      onlineCount: Number(c.online_count) || 0,
      totalPlayers: Number(c.total_players) || 0,
      googlePlayers: Number(c.google_players) || 0,
      guestPlayers: Number(c.guest_players) || 0,
      newUsers24h: Number(c.new_users_24h) || 0,
      newUsers7d: Number(c.new_users_7d) || 0,
      totalMessages: Number(c.total_messages) || 0,
      messages24h: Number(c.messages_24h) || 0,
      onlineUsers: onlineRes.rows.map((r) => ({
        podId: r.pod_id,
        worldId: Number(r.world_id),
        socketId: Number(r.socket_id),
        playerId: r.player_id || null,
        name: r.name,
        authType: r.auth_type,
        car: r.car,
        paint: r.paint,
        connectedAt: r.connected_at,
        lastSeenAt: r.last_seen_at,
      })),
      newUsers: newRes.rows.map(toAdminPlayerSummary),
    };
  }

  async listAdminPlayers({ q = '', filter = 'all', limit = 50, offset = 0 } = {}) {
    await this.init();
    const where = [];
    const params = [];
    if (filter === 'google' || filter === 'guest') {
      params.push(filter);
      where.push(`auth_type = $${params.length}`);
    } else if (filter === 'new24h') {
      where.push(`created_at >= NOW() - INTERVAL '24 hours'`);
    }
    const query = String(q || '').trim();
    if (query) {
      params.push(`%${query}%`);
      where.push(`(name ILIKE $${params.length} OR COALESCE(email, '') ILIKE $${params.length})`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    const countRes = await this.pool.query(`SELECT COUNT(*)::int AS total FROM players ${clause}`, params);
    const rowsRes = await this.pool.query(
      `SELECT * FROM players ${clause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    );
    return {
      total: Number(countRes.rows[0]?.total) || 0,
      limit: lim,
      offset: off,
      players: rowsRes.rows.map(toAdminPlayerSummary),
    };
  }

  async deletePlayer(playerId) {
    await this.init();
    await this.pool.query('DELETE FROM online_presence WHERE player_id = $1', [playerId]);
    const res = await this.pool.query('DELETE FROM players WHERE id = $1', [playerId]);
    return res.rowCount > 0;
  }

  async listAdminChat({ q = '', authType = 'all', worldId = null, limit = 100, offset = 0 } = {}) {
    await this.init();
    const where = [];
    const params = [];
    if (['google', 'guest', 'admin'].includes(authType)) {
      params.push(authType);
      where.push(`auth_type = $${params.length}`);
    }
    if (worldId !== null && worldId !== '' && Number.isFinite(Number(worldId))) {
      params.push(Number(worldId));
      where.push(`world_id = $${params.length}`);
    }
    const query = String(q || '').trim();
    if (query) {
      params.push(`%${query}%`);
      where.push(`(sender_name ILIKE $${params.length} OR message ILIKE $${params.length})`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    const countRes = await this.pool.query(`SELECT COUNT(*)::int AS total FROM chat_messages ${clause}`, params);
    const rowsRes = await this.pool.query(
      `SELECT id, player_id, sender_name, auth_type, world_id, channel, message, EXTRACT(EPOCH FROM created_at) * 1000 AS ts
       FROM chat_messages ${clause}
       ORDER BY id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    );
    return {
      total: Number(countRes.rows[0]?.total) || 0,
      limit: lim,
      offset: off,
      messages: rowsRes.rows.map((row) => ({
        id: Number(row.id),
        playerId: row.player_id || null,
        name: row.sender_name,
        authType: row.auth_type,
        world: Number(row.world_id),
        channel: row.channel,
        m: row.message,
        ts: Math.round(Number(row.ts)),
      })),
    };
  }

  async deleteChatMessage(messageId) {
    await this.init();
    const res = await this.pool.query('DELETE FROM chat_messages WHERE id = $1', [Number(messageId) || 0]);
    return res.rowCount > 0;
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
