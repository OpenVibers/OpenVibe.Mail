'use strict';
/**
 * A person's membership, read from OpenVibe.Billing (the owner's decision of 12-07 §10: Plus gives a short name and an
 * own address, Pro up to 10 own addresses). Billing keeps it as an entitlement of kind 'membership' whose scope is the
 * plan (GET /api/v1/entitlements/:subject, billing.entitlement.check: a Network grant to service:mail). One read a
 * minute a person; anything unreadable is no membership, so the free addresses still hold.
 *
 *   planOf(owner) → 'plus' | 'pro' | null       owner is a usr_ id, or 'user:usr_…'
 */
const { serviceAuth } = require('openvibe-contracts');

const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PLANS = new Set(['plus', 'pro']);

function createMembership({ config, fetchImpl = globalThis.fetch, log = console, now = Date.now, ttlMs = 60_000 }) {
    const secret = config.oauth && config.oauth.clientSecret;
    const tokens = secret ? serviceAuth.createTokenClient({
        tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId: config.oauth.clientId, clientSecret: secret,
        audience: 'openvibe.billing', scope: 'billing.entitlement.check', fetchImpl,
    }) : null;
    const base = String((config.billing && config.billing.internalUrl) || 'http://127.0.0.1:4600').replace(/\/+$/, '');
    const cache = new Map();
    async function planOf(owner) {
        const subject = String(owner || '').replace(/^user:/, '');
        if (!tokens || !SUBJECT.test(subject)) return null;
        const hit = cache.get(subject);
        if (hit && hit.until > now()) return hit.plan;
        let plan = null;
        try {
            const res = await fetchImpl(`${base}/api/v1/entitlements/${encodeURIComponent(subject)}`, { headers: { Accept: 'application/json', ...(await tokens.authHeaders()) }, signal: AbortSignal.timeout(3000) });
            if (res.status === 401 && tokens.invalidate) tokens.invalidate();
            if (res.ok) {
                const body = await res.json();
                const m = (body && Array.isArray(body.entitlements) ? body.entitlements : []).find((e) => e && e.kind === 'membership' && e.active !== false);
                plan = m && PLANS.has(String(m.scope)) ? String(m.scope) : null;
            } else if (res.status !== 404) log.warn(`[Mail] Billing's entitlements answered ${res.status}; the free addresses hold`);
        } catch (err) { log.warn(`[Mail] Billing's entitlements could not be read (${String((err && err.message) || err).slice(0, 120)})`); }
        if (cache.size > 5000) cache.clear();
        cache.set(subject, { plan, until: now() + ttlMs });
        return plan;
    }
    return { planOf };
}

module.exports = { createMembership };
