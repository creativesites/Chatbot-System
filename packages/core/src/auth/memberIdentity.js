// memberIdentity.js
// Works out who is talking to Mya from a signed token instead of trusting the
// user ID the client claims.
//
// Tokens are minted by the Hair Journey WordPress plugin with
//   base64(json) + "." + hex(HMAC-SHA256(json, MYAVANA_CHAT_SECRET))
// - /auth/chat-token (web widget): 5 minutes, aud "mya", userId = WP user ID
//   or "guest_<uuid>" for signed-out visitors.
// - /auth/sync-mobile-user (mobile app): 30 days, userId = WP user ID, plus
//   the member's email, which is the ID the app uses with Mya.
// The chatbot verifies with MYA_MEMBER_TOKEN_SECRET, which must equal
// MYAVANA_CHAT_SECRET in wp-config.php (comma-separate several to rotate).
//
// Rollout (MYA_AUTH_MODE):
//   off      - legacy: trust the claimed ID (no checks at all)
//   observe  - default: a valid token decides the identity; requests without
//              one still work as before, and are counted so you can see when
//              old app builds have gone
//   enforce  - requests without a valid token become an anonymous guest:
//              no conversation history, no Hair Journey data
// MYA_AUTH_ENFORCE_HISTORY=true applies enforce to the history and journal
// endpoints only, ahead of full enforcement.

const crypto = require('crypto');

const MODES = new Set(['off', 'observe', 'enforce']);
const GUEST_PREFIX = 'guest_';

function getAuthMode() {
    const mode = String(process.env.MYA_AUTH_MODE || 'observe').trim().toLowerCase();
    return MODES.has(mode) ? mode : 'observe';
}

function historyEnforced() {
    return getAuthMode() === 'enforce' || String(process.env.MYA_AUTH_ENFORCE_HISTORY || '').toLowerCase() === 'true';
}

function getSecrets() {
    return String(process.env.MYA_MEMBER_TOKEN_SECRET || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
}

function safeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    } catch {
        return false;
    }
}

/**
 * @returns {{ ok: true, payload: object } | { ok: false, reason: string }}
 */
function verifyMemberToken(token, { now = Date.now(), secrets = getSecrets() } = {}) {
    if (!token || typeof token !== 'string') return { ok: false, reason: 'missing' };
    if (!secrets.length) return { ok: false, reason: 'no_secret_configured' };
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'malformed' };
    const b64 = token.slice(0, dot);
    const sig = token.slice(dot + 1).toLowerCase();
    let json;
    try {
        json = Buffer.from(b64, 'base64').toString('utf8');
    } catch {
        return { ok: false, reason: 'malformed' };
    }
    // The signature covers the exact JSON bytes PHP produced; never re-serialise.
    const valid = secrets.some((secret) =>
        safeEqualHex(crypto.createHmac('sha256', secret).update(json, 'utf8').digest('hex'), sig)
    );
    if (!valid) return { ok: false, reason: 'bad_signature' };
    let payload;
    try {
        payload = JSON.parse(json);
    } catch {
        return { ok: false, reason: 'malformed' };
    }
    if (!payload || typeof payload !== 'object' || payload.userId === undefined || payload.userId === null || payload.userId === '') {
        return { ok: false, reason: 'no_subject' };
    }
    if (payload.exp && Number(payload.exp) * 1000 < now) return { ok: false, reason: 'expired' };
    if (payload.aud && payload.aud !== 'mya') return { ok: false, reason: 'wrong_audience' };
    return { ok: true, payload };
}

function extractToken(req) {
    const headers = (req && req.headers) || {};
    const explicit = headers['x-mya-token'] || headers['x-myavana-token'];
    if (explicit) return String(explicit).trim();
    const auth = headers.authorization || headers.Authorization;
    if (auth && /^Bearer\s+/i.test(auth)) return String(auth).replace(/^Bearer\s+/i, '').trim();
    const body = (req && req.body) || {};
    const ctx = body.experienceContext && typeof body.experienceContext === 'object' ? body.experienceContext : {};
    return ctx.chatToken || body.chatToken || null;
}

function guestIdFor(claimed) {
    const claimedStr = claimed === undefined || claimed === null ? '' : String(claimed);
    // A random guest ID the client made up is fine to keep; anything else is
    // namespaced so it can never collide with, or reach, a real member.
    if (claimedStr.startsWith(GUEST_PREFIX) && /^guest_[A-Za-z0-9-]{8,64}$/.test(claimedStr)) return claimedStr;
    const digest = crypto.createHash('sha256').update(claimedStr || 'anonymous').digest('hex').slice(0, 20);
    return `${GUEST_PREFIX}unverified_${digest}`;
}

// ---- counters, to see when it is safe to enforce ----
const stats = { since: new Date().toISOString(), verified: 0, guestToken: 0, mismatch: 0, unverified: {}, rejected: 0 };
function count(outcome, route, platform, reason) {
    if (outcome === 'unverified') {
        const key = `${route}|${platform || 'unknown'}|${reason}`;
        stats.unverified[key] = (stats.unverified[key] || 0) + 1;
    } else {
        stats[outcome] = (stats[outcome] || 0) + 1;
    }
}
function getAuthStats() {
    return { mode: getAuthMode(), historyEnforced: historyEnforced(), secretConfigured: getSecrets().length > 0, ...stats };
}

/**
 * Resolves the identity for a request.
 *
 * @param {object} req - Express request
 * @param {string|number|null} claimed - the user ID the client sent
 * @param {object} [opts]
 * @param {string} [opts.route] - label for logs and counters
 * @param {boolean} [opts.strict] - treat as enforce for this route (history/journal)
 * @returns {{ userId: string|null, verified: boolean, isGuest: boolean, reason: string, claimed: string|null, email: string|null }}
 */
function resolveIdentity(req, claimed, { route = 'chat', strict = false } = {}) {
    const mode = getAuthMode();
    const claimedStr = claimed === undefined || claimed === null || claimed === '' ? null : String(claimed);
    const platform = (req && req.headers && (req.headers['x-platform'] || req.headers['x-mya-platform'])) || null;

    if (mode === 'off') {
        return { userId: claimedStr, verified: false, isGuest: !claimedStr || claimedStr.startsWith(GUEST_PREFIX), reason: 'auth_off', claimed: claimedStr, email: null };
    }

    const result = verifyMemberToken(extractToken(req));
    if (result.ok) {
        const p = result.payload;
        const tokenId = String(p.userId);
        const tokenEmail = typeof p.email === 'string' && p.email ? p.email.toLowerCase() : null;
        const isGuest = Boolean(p.isGuest) || tokenId.startsWith(GUEST_PREFIX);
        let userId;
        let reason = 'token';
        if (claimedStr && (claimedStr === tokenId || (tokenEmail && claimedStr.toLowerCase() === tokenEmail))) {
            userId = claimedStr; // keep the form this client already stores conversations under
        } else if (claimedStr && claimedStr.includes('@') && tokenEmail) {
            userId = tokenEmail;
            reason = 'token_overrode_claim';
        } else {
            userId = tokenId;
            if (claimedStr && !(claimedStr.startsWith(GUEST_PREFIX) && isGuest)) reason = 'token_overrode_claim';
        }
        if (reason === 'token_overrode_claim') {
            count('mismatch');
            console.warn(`[auth] ${route}: claimed user did not match the token; using the token's identity.`);
        } else {
            count(isGuest ? 'guestToken' : 'verified');
        }
        return { userId, verified: true, isGuest, reason, claimed: claimedStr, email: tokenEmail };
    }

    count('unverified', route, platform, result.reason);
    const enforce = mode === 'enforce' || strict;
    if (!enforce) {
        return { userId: claimedStr, verified: false, isGuest: !claimedStr || claimedStr.startsWith(GUEST_PREFIX), reason: `unverified:${result.reason}`, claimed: claimedStr, email: null };
    }
    count('rejected');
    return { userId: guestIdFor(claimedStr), verified: false, isGuest: true, reason: `guest:${result.reason}`, claimed: claimedStr, email: null };
}

/**
 * For endpoints that read or write a member's stored data. Returns the user ID
 * to use, or null when the request must be refused (enforced and unverified).
 */
function resolveDataOwner(req, claimed, route) {
    const strict = historyEnforced();
    const id = resolveIdentity(req, claimed, { route, strict });
    if (strict && !id.verified && !(id.isGuest && id.claimed && id.claimed === id.userId)) return null;
    return id.userId;
}

module.exports = {
    GUEST_PREFIX,
    getAuthMode,
    historyEnforced,
    verifyMemberToken,
    extractToken,
    resolveIdentity,
    resolveDataOwner,
    guestIdFor,
    getAuthStats,
};
