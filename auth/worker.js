// pushtotalk token exchange — a Cloudflare Worker that holds the GitHub App's client secret.
//
//   POST /token    { code, code_verifier, redirect_uri }  → GitHub user access + refresh token
//   POST /refresh  { refresh_token }                      → new pair (refresh tokens rotate)
//
// Why it exists: the web flow's code exchange and refresh need the client secret, and github.com/login/*
// sends no CORS headers. It stores nothing and logs nothing; it only adds the secret and passes through.
// Only the callback URLs in core/app-config.js may call it (CORS + redirect_uri check).
//
// Config: GITHUB_APP.clientId (public, bundled from core/app-config.js) and the secret CLIENT_SECRET.
import { GITHUB_APP } from '../core/app-config.js';

const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const PASS_FIELDS = ['access_token', 'expires_in', 'refresh_token', 'refresh_token_expires_in', 'token_type', 'error', 'error_description'];
const MAX_BODY = 4096;

const originOf = (url) => { try { return new URL(url).origin; } catch (_) { return null; } };

/**
 * Platform-neutral core (testable on any Node): req = { method, path, origin, body: string }.
 * Returns { status, headers, body: string }.
 */
export async function handle(req, env, fetchImpl, app = GITHUB_APP) {
  const callbacks = app.callbackUrls;
  const allowed = new Set(callbacks.map(originOf));
  const origin = req.origin || '';
  if (!allowed.has(origin)) return reply(403, { error: 'origin_not_allowed' });

  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (req.method === 'OPTIONS') return { status: 204, headers: cors, body: '' };
  if (req.method !== 'POST' || !['/token', '/refresh'].includes(req.path)) return reply(404, { error: 'not_found' }, cors);
  if (!env.CLIENT_SECRET || !app.clientId) return reply(500, { error: 'not_configured' }, cors);
  if ((req.body || '').length > MAX_BODY) return reply(413, { error: 'too_large' }, cors);

  let input;
  try { input = JSON.parse(req.body || ''); } catch (_) { return reply(400, { error: 'invalid_json' }, cors); }
  const str = (v, max = 512) => typeof v === 'string' && v.length > 0 && v.length <= max;

  const params = { client_id: app.clientId, client_secret: env.CLIENT_SECRET };
  if (req.path === '/token') {
    if (!str(input.code, 256) || !str(input.code_verifier, 128) || !str(input.redirect_uri)) {
      return reply(400, { error: 'invalid_request' }, cors);
    }
    // The page can only redeem codes for its own registered callback URL.
    if (!callbacks.includes(input.redirect_uri) || originOf(input.redirect_uri) !== origin) {
      return reply(400, { error: 'redirect_uri_mismatch' }, cors);
    }
    Object.assign(params, { code: input.code, code_verifier: input.code_verifier, redirect_uri: input.redirect_uri });
  } else {
    if (!str(input.refresh_token, 256) || !input.refresh_token.startsWith('ghr_')) return reply(400, { error: 'invalid_request' }, cors);
    Object.assign(params, { grant_type: 'refresh_token', refresh_token: input.refresh_token });
  }

  let data;
  try {
    const res = await fetchImpl(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'pushtotalk-auth' },
      body: new URLSearchParams(params).toString(),
    });
    data = JSON.parse(await res.text());
  } catch (_) {
    return reply(502, { error: 'github_unreachable' }, cors);
  }
  const out = {};
  for (const k of PASS_FIELDS) if (data && data[k] !== undefined) out[k] = data[k];
  if (out.error === 'incorrect_client_credentials') out.error_description = 'Sign-in service misconfigured.'; // don't echo details
  return reply(out.access_token ? 200 : 400, out, cors);
}

function reply(status, data, headers = {}) {
  return {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
    body: JSON.stringify(data),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const r = await handle(
      { method: request.method, path: url.pathname, origin: request.headers.get('Origin'), body: request.method === 'POST' ? await request.text() : '' },
      env, fetch,
    );
    return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
  },
};
