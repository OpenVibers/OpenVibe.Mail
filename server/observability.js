'use strict';

/**
 * What the service tells the outside about itself: is it alive, is it ready, and what is it doing.
 *
 * The health answer says nothing about mail and nothing about anybody. The readiness answer asks two questions —
 * can the database answer, and can the mail server answer — and refuses when either cannot, so a half-up service
 * does not take traffic.
 */
// Readiness in openvibe-shared/ready's shape (12-05: the status page counted the ad-hoc {status:'ok'} as degraded, since no
// check could be verified): the database and the mail server are named checks; the database's pool and the domain count
// stay in the answer as details.
function createServiceReadiness({ db, config, stalwart, version = null }) {
    const { createReadiness, skip } = require('openvibe-shared/ready');
    let domains = null;
    let pool = null;
    return createReadiness({
        service: 'mail',
        checks: [
            { name: 'db', required: true, check: async () => { const r = await db.ready(); if (r.ok) pool = r.detail; return r.ok || r.error || 'the database did not answer'; } },
            { name: 'mail_server', required: true, cacheMs: 15000, check: async () => {
                if (!stalwart) return skip('mail server not configured');
                domains = (await stalwart.listDomains()).length;
                return true;
            } },
            { name: 'events', required: false, check: () => (config && config.events && config.events.url ? true : skip('events off')) },
        ],
        details: () => ({ version, database: pool, mail_server: domains == null ? null : { domains } }),
    });
}

module.exports = { createServiceReadiness };
