'use strict';
// A member's own addresses (the owner's decision of 12-07 §10: Plus "short name + own address", Pro "up to 10 own
// addresses"). Free: one named address of 3+ characters. Plus: a two-character name, and two named addresses. Pro: up
// to ten named addresses. The route reads the plan from Billing (domain/membership.js); unreadable is free.
const test = require('node:test');
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');
const person = require('../server/domain/person-mail');
const { createMembership } = require('../server/domain/membership');

test('a plan decides how many named addresses and how short a name', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const make = (owner, local, plan) => person.createAddress({ db: s.db, config: s.config, owner, local, kind: 'name', plan });
    const free = s.network.addUser('freeone');
    const plus = s.network.addUser('plusone');
    const pro = s.network.addUser('proone');

    await make(free.subject, 'freeone', null);
    await assert.rejects(make(free.subject, 'freetwo', null), /already have a named address.*membership gives you more/);
    await assert.rejects(make(free.subject, 'ab', null), /3–32/, 'a free name is 3+ characters');

    await make(plus.subject, 'pq', 'plus');                       // a short name
    await make(plus.subject, 'plustwo', 'plus');                  // and one more of their own
    await assert.rejects(make(plus.subject, 'plusthree', 'plus'), /2 named addresses, the most your Plus membership gives/);

    for (let i = 0; i < 10; i++) await make(pro.subject, `pro${i}x`, 'pro');
    await assert.rejects(make(pro.subject, 'proeleven', 'pro'), /10 named addresses, the most your Pro membership gives/);
    assert.equal(person.namedAllowed(null), 1);
    assert.equal(person.namedAllowed('plus'), 2);
    assert.equal(person.namedAllowed('pro'), 10);
});

test('the plan comes from Billing\'s entitlements; unreadable is free', async () => {
    const SUB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
    let billingUp = true;
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname === '/oauth/token') return new Response(JSON.stringify({ access_token: 't', token_type: 'Bearer', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
        if (u.pathname === `/api/v1/entitlements/${SUB}`) return billingUp
            ? new Response(JSON.stringify({ entitlements: [{ kind: 'membership', scope: 'pro', active: true }] }), { status: 200, headers: { 'content-type': 'application/json' } })
            : new Response('{}', { status: 503 });
        return new Response('{}', { status: 404 });
    };
    const config = { oauth: { clientId: 'mail', clientSecret: 's' }, network: { internalUrl: 'http://network.test' }, billing: { internalUrl: 'http://billing.test' } };
    const m = createMembership({ config, fetchImpl, log: { warn() {} } });
    assert.equal(await m.planOf(`user:${SUB}`), 'pro');
    billingUp = false;
    const fresh = createMembership({ config, fetchImpl, log: { warn() {} } });
    assert.equal(await fresh.planOf(SUB), null, 'Billing down: free');
    assert.equal(await createMembership({ config: { ...config, oauth: { clientId: 'mail', clientSecret: '' } }, fetchImpl }).planOf(SUB), null, 'no OAuth client: free');
});
