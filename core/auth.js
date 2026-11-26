// Sign-in with the pushtotalk GitHub App (browser + Node, no dependencies).
//
//   Web:  authorization-code flow with PKCE. github.com/login/* has no CORS and the code exchange needs the
//         client secret, so the page talks to the token-exchange Worker (auth/worker.js) instead.
//   CLI:  device flow, straight to github.com — needs no secret, not even for refreshing.
//
// User access tokens (ghu_) live 8 h, refresh tokens (ghr_) 6 months. Refresh tokens rotate: once used,
// the old pair is dead. createTokenAuth() therefore refreshes single-flight, under a lock when one is given.

export const OAUTH_BASE = 'https://github.com';
const EARLY_REFRESH_MS = 5 * 60 * 1000; // refresh a bit before the access token runs out

/** A token set as stored by the clients. */
export function tokenSetFromResponse(data, now = Date.now()) {
  if (!data || data.error || !data.access_token) {
    const err = new Error(oauthErrorMessage(data));
    err.code = (data && data.error) || 'invalid_response';
    throw err;
  }
  return {
    kind: 'app',
    access: data.access_token,
    refresh: data.refresh_token || null,
    expiresAt: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
    refreshExpiresAt: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : null,
  };
}

export function oauthErrorMessage(data) {
  const code = data && data.error;
  const known = {
    access_denied: 'Sign-in was cancelled on GitHub.',
    bad_verification_code: 'The sign-in code expired or was already used. Please sign in again.',
    bad_refresh_token: 'Your session expired. Please sign in again.',
    expired_token: 'The device code expired. Run the login again.',
    device_flow_disabled: 'Device sign-in is not enabled for this GitHub App (app settings → "Enable Device Flow").',
    incorrect_client_credentials: 'The sign-in service is misconfigured (client ID/secret).',
    redirect_uri_mismatch: 'This site is not registered as a callback URL of the GitHub App.',
    unverified_user_email: 'Verify your email address on GitHub first.',
  };
  return known[code] || (data && data.error_description) || 'GitHub sign-in failed.';
}

/**
 * Wraps a stored token set for GitHubApi({ auth }).
 *   load()            → current token set (re-read every time: another tab/process may have refreshed)
 *   save(set|null)    → persist (null = signed out)
 *   refresh(rt)       → raw GitHub token response for a refresh token
 *   lock(fn)          → optional mutual exclusion, e.g. navigator.locks
 */
export function createTokenAuth({ load, save, refresh, lock, now = () => Date.now() }) {
  let inflight = null;

  async function doRefresh(stale) {
    const run = async () => {
      const cur = load();
      if (!cur) return null;
      // Someone else refreshed while we waited — use theirs, don't burn the rotated refresh token.
      if (cur.access !== stale && !(cur.expiresAt && now() >= cur.expiresAt - EARLY_REFRESH_MS)) return cur.access;
      if (!cur.refresh || (cur.refreshExpiresAt && now() >= cur.refreshExpiresAt)) { save(null); return null; }
      let data;
      try {
        data = await refresh(cur.refresh);
      } catch (e) {
        if (e && e.code === 'bad_refresh_token') { save(null); return null; }
        throw e; // network trouble: keep the session, try again later
      }
      if (data && data.error) {
        if (data.error === 'bad_refresh_token') { save(null); return null; }
        throw new Error(oauthErrorMessage(data));
      }
      const next = tokenSetFromResponse(data, now());
      save(next);
      return next.access;
    };
    return lock ? lock(run) : run();
  }

  return {
    kind: 'app',
    async getToken() {
      const cur = load();
      if (!cur) return null;
      if (cur.expiresAt && now() >= cur.expiresAt - EARLY_REFRESH_MS) return this.refresh(cur.access);
      return cur.access;
    },
    /** Returns a fresh access token, or null when the session is over (caller must sign in again). */
    refresh(stale) {
      if (!inflight) inflight = doRefresh(stale).finally(() => { inflight = null; });
      return inflight;
    },
  };
}

// ---------------------------------------------------------------------------
// Web: authorization-code flow with PKCE
// ---------------------------------------------------------------------------

const b64url = (bytes) => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64 = typeof btoa === 'function' ? btoa(bin) : Buffer.from(bin, 'binary').toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export function randomString(bytes = 32, cryptoImpl = globalThis.crypto) {
  return b64url(cryptoImpl.getRandomValues(new Uint8Array(bytes)));
}

/** S256 code challenge (43 chars) for a code verifier. */
export async function pkceChallenge(verifier, cryptoImpl = globalThis.crypto) {
  const digest = await cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export function authorizeUrl({ clientId, redirectUri, state, codeChallenge, login, oauthBase = OAUTH_BASE }) {
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, state, code_challenge: codeChallenge, code_challenge_method: 'S256',
  });
  if (login) q.set('login', login);
  return `${oauthBase}/login/oauth/authorize?${q}`;
}

/** POST JSON to the token-exchange Worker; returns GitHub's token response (or { error }). */
export async function workerPost(fetchImpl, authUrl, path, body) {
  const res = await fetchImpl(authUrl.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = JSON.parse(await res.text()); } catch (_) { /* not JSON */ }
  if (!data) {
    const err = new Error(`Sign-in service error (${res.status}).`);
    err.code = 'service_error';
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// CLI: device flow (no client secret anywhere)
// ---------------------------------------------------------------------------

async function oauthForm(fetchImpl, url, params) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch (_) { return { error: 'invalid_response', error_description: `GitHub answered ${res.status}` }; }
}

export async function startDeviceFlow({ clientId, fetch: fetchImpl, oauthBase = OAUTH_BASE }) {
  const data = await oauthForm(fetchImpl, `${oauthBase}/login/device/code`, { client_id: clientId });
  if (data.error || !data.device_code) throw new Error(oauthErrorMessage(data));
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    interval: Number(data.interval) || 5,
    expiresIn: Number(data.expires_in) || 900,
  };
}

export async function pollDeviceFlow({
  clientId, deviceCode, interval = 5, expiresIn = 900, fetch: fetchImpl, oauthBase = OAUTH_BASE,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(),
}) {
  const end = now() + expiresIn * 1000;
  let wait = interval;
  while (now() < end) {
    await sleep(wait * 1000);
    const data = await oauthForm(fetchImpl, `${oauthBase}/login/oauth/access_token`, {
      client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (data.access_token) return tokenSetFromResponse(data, now());
    if (data.error === 'authorization_pending') continue;
    if (data.error === 'slow_down') { wait = Number(data.interval) || wait + 5; continue; }
    const err = new Error(oauthErrorMessage(data));
    err.code = data.error;
    throw err;
  }
  const err = new Error(oauthErrorMessage({ error: 'expired_token' }));
  err.code = 'expired_token';
  throw err;
}

/** Refresh for device-flow tokens: allowed without the client secret. */
export function refreshDeviceToken({ clientId, refreshToken, fetch: fetchImpl, oauthBase = OAUTH_BASE }) {
  return oauthForm(fetchImpl, `${oauthBase}/login/oauth/access_token`, {
    client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken,
  });
}
