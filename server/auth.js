// Google OAuth 2.0 + cookie session helpers for Horizon.
import crypto from 'node:crypto';
import { sanitizeDriverName } from './db.js';

export const SESSION_COOKIE = 'horizon_session';
export const OAUTH_STATE_COOKIE = 'horizon_oauth_state';
export const ADMIN_COOKIE = 'horizon_admin_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const ADMIN_MAX_AGE = 12 * 60 * 60;

export function adminPassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  return process.env.NODE_ENV === 'production' ? '' : 'admin';
}

export function verifyAdminPassword(candidate) {
  const expected = adminPassword();
  if (!expected || typeof candidate !== 'string' || !candidate) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(candidate).digest();
  return crypto.timingSafeEqual(a, b);
}

export function makeAdminToken() {
  const secret = adminPassword();
  if (!secret) return '';
  const exp = Date.now() + ADMIN_MAX_AGE * 1000;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAdminToken(token) {
  const secret = adminPassword();
  if (!secret || !token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now() || !nonce) return false;
  const payload = `${expStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function makeAdminCookie(token, secure) {
  return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ADMIN_MAX_AGE}${secure ? '; Secure' : ''}`;
}

export function googleConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || '';
  return {
    enabled: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
  };
}

export function parseCookies(req) {
  const header = req?.headers?.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function isSecureRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto === 'https') return true;
  if ((process.env.PUBLIC_ORIGIN || '').startsWith('https://')) return true;
  return Boolean(req?.socket?.encrypted);
}

export function requestOrigin(req) {
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN.replace(/\/+$/, '');
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() || (req?.socket?.encrypted ? 'https' : 'http');
  const host = req?.headers?.host || 'localhost:8080';
  return `${proto}://${host}`;
}

export function makeSessionCookie(token, secure) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure ? '; Secure' : ''}`;
}

export function clearCookieHeader(name, secure) {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function makeOAuthStateCookie(state, secure) {
  return `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${secure ? '; Secure' : ''}`;
}

export function buildGoogleAuthUrl(req) {
  const { clientId } = googleConfig();
  const state = crypto.randomBytes(24).toString('hex');
  const redirectUri = `${requestOrigin(req)}/api/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  return {
    state,
    redirectUri,
    url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
  };
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export async function exchangeGoogleCode({ code, redirectUri }) {
  const { enabled, clientId, clientSecret } = googleConfig();
  if (!enabled) throw new Error('Google sign-in is not configured on this server.');
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.access_token) {
    throw new Error(tokens.error_description || tokens.error || 'Google token exchange failed.');
  }
  const idPayload = decodeJwtPayload(tokens.id_token);
  if (idPayload && idPayload.aud && idPayload.aud !== clientId) {
    throw new Error('Google token audience mismatch.');
  }
  const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = await userRes.json().catch(() => ({}));
  if (!userRes.ok || !profile.sub) {
    throw new Error('Failed to fetch Google user profile.');
  }
  const emailHandle = typeof profile.email === 'string' ? profile.email.split('@')[0] : '';
  const defaultName = sanitizeDriverName(profile.given_name || profile.name || emailHandle, 'Driver');
  return {
    sub: String(profile.sub),
    email: profile.email || null,
    avatarUrl: profile.picture || null,
    defaultName,
  };
}
