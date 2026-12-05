'use strict';
// Readiness in openvibe-shared/ready's shape (12-05): the status page read Mail's ad-hoc {status:'ok'} as degraded.
// The database and the mail server are named checks; a mail server that does not answer makes it not ready.
const assert = require('assert');
const { createServiceReadiness } = require('../server/observability');
const call = async (r) => { const body = await r.run(); return { status: body.ready ? 200 : 503, body }; };
(async () => {
    const db = { ready: async () => ({ ok: true, detail: { store: 'postgresql' } }) };
    let up = await call(createServiceReadiness({ db, config: { events: { url: 'http://x' } }, stalwart: { listDomains: async () => ['a', 'b'] }, version: '0.1.0' }));
    assert.strictEqual(up.body.ready, true, JSON.stringify(up.body));
    assert.strictEqual(up.body.checks.db.status, 'ok');
    assert.strictEqual(up.body.checks.mail_server.status, 'ok');
    assert.strictEqual(up.body.service, 'mail');
    const down = await call(createServiceReadiness({ db, config: {}, stalwart: { listDomains: async () => { throw new Error('refused'); } } }));
    assert.strictEqual(down.body.ready, false, 'the mail server down: not ready');
    assert.strictEqual(down.status, 503);
    console.log('mail ready shape: named checks, mail server down is not ready: passed');
})().catch((e) => { console.error(e); process.exit(1); });
