'use strict';
/**
 * The API of OpenVibe.Mail.
 *
 * The rules these tests hold: a person may do everything with their own addresses and nothing at all with somebody
 * else's; a burner made without an account is read with its token; a message body is never in an answer and never
 * in a log line.
 */
const test = require('node:test');
const assert = require('node:assert');
const { boot } = require('./helpers/boot');

test('a person makes a mask, and the mask is theirs', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/masks', { as: alice, json: { label: 'Amazon', purpose: 'shopping' } });
    assert.strictEqual(made.status, 201);
    assert.match(made.body.mask.address, /^amazon\.[a-z0-9]{4}@mask\.openvibe\.email$/);
    assert.strictEqual(made.body.mask.label, 'Amazon');
    assert.strictEqual(made.body.mask.enabled, true);

    const list = await s.get('/api/v1/masks', { as: alice });
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.body.masks.length, 1);

    const rows = await s.db.many('SELECT envelope FROM event_outbox ORDER BY id');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].envelope.event_type, 'mail.mask.created');
});

test('another person does not find the mask', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    const bob = s.network.addUser('bob');

    const made = await s.post('/api/v1/masks', { as: alice, json: { label: 'Amazon' } });
    const id = made.body.mask.id;

    const seen = await s.get(`/api/v1/masks/${id}`, { as: bob });
    assert.strictEqual(seen.status, 404);
    assert.strictEqual(seen.body.code, 'mail.not_found');

    const list = await s.get('/api/v1/masks', { as: bob });
    assert.strictEqual(list.body.masks.length, 0);
});

test('a mask without a token is not found', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const made = await s.post('/api/v1/masks', { json: { label: 'Amazon' } });
    assert.strictEqual(made.status, 401);
});

test('turning a mask off makes the mail server forget it', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/masks', { as: alice, json: { label: 'Amazon' } });
    const id = made.body.mask.id;

    const off = await s.del(`/api/v1/masks/${id}`, { as: alice });
    assert.strictEqual(off.status, 200);
    assert.strictEqual(off.body.mask.enabled, false);
    assert.ok(s.mail.calls.invalidateCaches >= 1, 'the mail server was told to forget the address');

    const again = await s.del(`/api/v1/masks/${id}`, { as: alice });
    assert.strictEqual(again.status, 404);
});

test('a person has twenty masks and no more', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    for (let i = 0; i < 20; i++) {
        const made = await s.post('/api/v1/masks', { as: alice, json: { label: `site${i}` } });
        assert.strictEqual(made.status, 201);
    }
    const over = await s.post('/api/v1/masks', { as: alice, json: { label: 'one more' } });
    assert.strictEqual(over.status, 409);
    assert.strictEqual(over.body.code, 'mail.mask_limit');
});

test('a burner made without an account is read with its token', async (t) => {
    const s = await boot();
    t.after(() => s.close());

    const made = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    assert.strictEqual(made.status, 201);
    assert.strictEqual(made.body.burner.owner, null);
    assert.match(made.body.burner.address, /^[a-z0-9]{8}@burn[12]\.openvibe\.email$/);
    assert.ok(made.body.token, 'the token comes back once');
    assert.ok(made.body.token.startsWith('mbt_'));

    const without = await s.get(`/api/v1/burners/${made.body.burner.id}/messages`);
    assert.strictEqual(without.status, 404);

    const withToken = await s.get(`/api/v1/burners/${made.body.burner.id}/messages`, { token: made.body.token });
    assert.strictEqual(withToken.status, 200);
    assert.deepStrictEqual(withToken.body.messages, []);
});

test('a burner without an account lives for ten minutes', async (t) => {
    const s = await boot();
    t.after(() => s.close());

    const made = await s.post('/api/v1/burners', { json: { expires: '7d' } });
    assert.strictEqual(made.status, 400);
    assert.strictEqual(made.body.code, 'mail.anon_expiry');
});

test('a person makes a burner of their own, and nobody else may read it', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    const bob = s.network.addUser('bob');

    const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    assert.strictEqual(made.status, 201);
    assert.strictEqual(made.body.burner.owner, alice.subject);
    assert.strictEqual(made.body.token, null, 'a burner of a person needs no token');

    const mine = await s.get(`/api/v1/burners/${made.body.burner.id}/messages`, { as: alice });
    assert.strictEqual(mine.status, 200);

    const theirs = await s.get(`/api/v1/burners/${made.body.burner.id}/messages`, { as: bob });
    assert.strictEqual(theirs.status, 404);
});

test('a person has five burners alive at once', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    for (let i = 0; i < 5; i++) {
        const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
        assert.strictEqual(made.status, 201);
    }
    const over = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    assert.strictEqual(over.status, 409);
    assert.strictEqual(over.body.code, 'mail.burner_limit');
    // The limit it was counted against, so the page can tell "at the limit" from "one has just freed up".
    assert.strictEqual(over.body.limit, 5);
});

test('the burner limit answer names the limit and when the first live burner expires', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const { sql } = require('openvibe-sdk/db');
    const alice = s.network.addUser('alice');
    const bob = s.network.addUser('bob');
    const make = (who, json) => s.post('/api/v1/burners', { as: who, json });

    // Not counted and not named: one that has expired, one that has taken its only message, and another person's.
    const gone = await make(alice, { expires: '10m' });
    await s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 second' WHERE id = ${gone.body.burner.id}`);
    const used = await make(alice, { expires: '10m', first_message_only: true });
    await s.db.exec(sql`UPDATE mail_burners SET first_message_at = now() WHERE id = ${used.body.burner.id}`);
    assert.strictEqual((await make(bob, { expires: '10m' })).status, 201);

    const made = [];
    for (const expires of ['7d', '1d', '1h', '1d', '7d']) {
        const r = await make(alice, { expires });
        assert.strictEqual(r.status, 201);
        made.push(r.body.burner);
    }
    const soonest = made[2].expires_at;

    const over = await make(alice, { expires: '1h' });
    assert.strictEqual(over.status, 409);
    assert.strictEqual(over.body.code, 'mail.burner_limit');
    assert.strictEqual(over.body.status, 409);
    assert.strictEqual(over.body.limit, 5);
    assert.strictEqual(over.body.live, 5);
    assert.strictEqual(over.body.first_expires_at, soonest);
    assert.strictEqual(over.body.room_at, soonest);

    // The clock moves past the first expiry: there is room for one, and the next answer names the next expiry.
    await s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 second' WHERE id = ${made[2].id}`);
    const next = await make(alice, { expires: '7d' });
    assert.strictEqual(next.status, 201);
    const again = await make(alice, { expires: '1h' });
    assert.strictEqual(again.status, 409);
    const nextSoonest = [made[1].expires_at, made[3].expires_at].sort()[0];
    assert.strictEqual(again.body.first_expires_at, nextSoonest);
    assert.strictEqual(again.body.room_at, nextSoonest);

    // The limit lowered below what she has (5 live, limit 3): room comes only after three have expired.
    s.config.limits.maxLiveBurners = 3;
    const lowered = await make(alice, { expires: '1h' });
    assert.strictEqual(lowered.status, 409);
    assert.strictEqual(lowered.body.limit, 3);
    assert.strictEqual(lowered.body.live, 5);
    assert.strictEqual(lowered.body.first_expires_at, nextSoonest);
    const live = [made[0], made[1], made[3], made[4], next.body.burner].map((b) => b.expires_at).sort();
    assert.strictEqual(lowered.body.room_at, live[2]);

    // A limit of 0: nothing live, no time to name.
    s.config.limits.maxLiveBurners = 0;
    const carol = s.network.addUser('carol');
    const none = await make(carol, { expires: '1h' });
    assert.strictEqual(none.status, 409);
    assert.strictEqual(none.body.limit, 0);
    assert.strictEqual(none.body.live, 0);
    assert.strictEqual(none.body.first_expires_at, null);
    assert.strictEqual(none.body.room_at, null);
});

test('the burner limit answer names the times only to a caller that may read the burner list', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    for (let i = 0; i < 5; i++) {
        assert.strictEqual((await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } })).status, 201);
    }
    const now = Math.floor(Date.now() / 1000);
    const app = (cap, jti) => s.network.signJwt({ iss: s.network.url, sub: 'svc:mail-test', actor_type: 'service',
        aud: ['openvibe.mail'], cap, on_behalf_of: alice.subject, iat: now, exp: now + 300, jti });
    const facts = ['live', 'first_expires_at', 'room_at'];

    // The Companion's mask-only token and an app that may write but not read: GET /burners is closed to them, so
    // the 409 does not tell them how many burners the person has or when they expire.
    for (const bearer of [s.network.dockToken(alice), app(['mail.addresses.write'], 'burner-limit-write')]) {
        assert.strictEqual((await s.get('/api/v1/burners', { bearer })).status, 403);
        const over = await s.post('/api/v1/burners', { bearer, json: { expires: '1h' } });
        assert.strictEqual(over.status, 409);
        assert.strictEqual(over.body.code, 'mail.burner_limit');
        // The limit itself is the service's setting and goes to every caller (main's rule for the page).
        assert.strictEqual(over.body.limit, 5);
        for (const key of facts) assert.ok(!(key in over.body), `${key} is not named to a caller that cannot read the list`);
    }

    // An app that may read the list is told what the list would show.
    const reader = app(['mail.addresses.write', 'mail.messages.read'], 'burner-limit-read');
    assert.strictEqual((await s.get('/api/v1/burners', { bearer: reader })).status, 200);
    const told = await s.post('/api/v1/burners', { bearer: reader, json: { expires: '1h' } });
    assert.strictEqual(told.status, 409);
    assert.strictEqual(told.body.live, 5);
    assert.ok(told.body.first_expires_at);
});

test('the code endpoint gives the code that arrived', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    const burner = made.body.burner;

    s.mail.deliver({
        mailboxAddress: burner.address,
        to: burner.address,
        subject: 'Your verification code',
        text: 'Your verification code is 918273. It expires in 10 minutes.',
    });

    const code = await s.get(`/api/v1/burners/${burner.id}/code`, { as: alice });
    assert.strictEqual(code.status, 200);
    assert.strictEqual(code.body.code, '918273');
    assert.ok(code.body.received_at);
});

test('the code endpoint says so when no code has arrived', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    const code = await s.get(`/api/v1/burners/${made.body.burner.id}/code`, { as: alice });
    assert.strictEqual(code.status, 404);
    assert.strictEqual(code.body.code, 'mail.no_code');
});

test('a code that has not arrived says the address is live and until when', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const made = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    const code = await s.get(`/api/v1/burners/${made.body.burner.id}/code`, { token: made.body.token });
    assert.strictEqual(code.status, 404);
    assert.strictEqual(code.body.code, 'mail.no_code');
    assert.strictEqual(code.body.state, 'live');
    assert.strictEqual(code.body.expires_at, made.body.burner.expires_at);
});

test('an expired burner not yet purged answers 410 and reads none of its mail', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    const guest = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    const owned = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    for (const made of [guest, owned]) {
        s.mail.deliver({
            mailboxAddress: made.body.burner.address,
            to: made.body.burner.address,
            subject: 'Your verification code',
            text: 'Your verification code is 918273.',
        });
    }
    // The clock has passed the expiry; the purge job has not run yet.
    await s.db.exec("UPDATE mail_burners SET expires_at = now() - interval '1 minute'");
    const reads = { list: s.mail.calls.listMessages, body: s.mail.calls.messageBody };

    for (const [made, who] of [[guest, { token: guest.body.token }], [owned, { as: alice }]]) {
        for (const what of ['code', 'messages']) {
            const got = await s.get(`/api/v1/burners/${made.body.burner.id}/${what}`, who);
            assert.strictEqual(got.status, 410, `${what}: the address is gone`);
            assert.strictEqual(got.body.code, 'mail.burner_expired');
            assert.strictEqual(got.body.state, 'expired');
            assert.ok(got.body.expires_at);
            assert.ok(!JSON.stringify(got.body).includes('918273'), `${what}: no code from an expired address`);
        }
    }
    assert.deepStrictEqual({ list: s.mail.calls.listMessages, body: s.mail.calls.messageBody }, reads, 'the mail server was not read');

    // Somebody else still learns nothing, expired or not.
    const bob = s.network.addUser('bob');
    const theirs = await s.get(`/api/v1/burners/${owned.body.burner.id}/code`, { as: bob });
    assert.strictEqual(theirs.status, 404);
    assert.strictEqual(theirs.body.code, 'mail.not_found');
});

/** The burner's time runs out (or the purge removes it) while the mail server is answering `method`. */
function duringRead(s, method, change) {
    const real = s.mail[method].bind(s.mail);
    let armed = null;
    s.mail[method] = async (...args) => {
        const out = await real(...args);
        if (armed) { const id = armed; armed = null; await change(id); }
        return out;
    };
    return { arm: (id) => { armed = id; } };
}

test('a burner that expires during the read serves nothing it read', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const { sql } = require('openvibe-sdk/db');
    const expire = (id) => s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 second' WHERE id = ${id}`);
    const purge = (id) => s.db.exec(sql`DELETE FROM mail_burners WHERE id = ${id}`);
    const cases = [
        { what: 'code', method: 'listMessages', change: expire },
        { what: 'code', method: 'messageBody', change: expire },
        { what: 'code', method: 'messageBody', change: purge },
        { what: 'messages', method: 'listMessages', change: expire },
    ];
    for (const c of cases) {
        const label = `${c.what}, ${c.change === purge ? 'purged' : 'expired'} during ${c.method}`;
        const made = await s.post('/api/v1/burners', { json: { expires: '10m' } });
        s.mail.deliver({
            mailboxAddress: made.body.burner.address,
            to: made.body.burner.address,
            subject: 'Your verification code',
            text: 'Your verification code is 918273.',
        });
        const real = s.mail[c.method];
        duringRead(s, c.method, c.change).arm(made.body.burner.id);
        const got = await s.get(`/api/v1/burners/${made.body.burner.id}/${c.what}`, { token: made.body.token });
        s.mail[c.method] = real;
        assert.strictEqual(got.status, 410, `${label}: the address is gone`);
        assert.strictEqual(got.body.code, 'mail.burner_expired', label);
        assert.strictEqual(got.body.state, 'expired', label);
        assert.strictEqual(got.body.expires_at && typeof got.body.expires_at, 'string', label);
        assert.ok(!got.text.includes('918273'), `${label}: no code`);
        assert.ok(!got.text.includes('Your verification code'), `${label}: no subject`);
    }
});

test('an expired burner says its mail is deleted only once the purge has deleted it', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const { sql } = require('openvibe-sdk/db');
    const deliver = (made) => s.mail.deliver({
        mailboxAddress: made.body.burner.address,
        to: made.body.burner.address,
        subject: 'Your verification code',
        text: 'Your verification code is 918273.',
    });

    // Expired, the purge still to run: out of reach, not deleted. Its mail is still on the mail server.
    const pending = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    deliver(pending);
    await s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 minute' WHERE id = ${pending.body.burner.id}`);
    for (const what of ['code', 'messages']) {
        const got = await s.get(`/api/v1/burners/${pending.body.burner.id}/${what}`, { token: pending.body.token });
        assert.strictEqual(got.status, 410, what);
        assert.strictEqual(got.body.code, 'mail.burner_expired', what);
        assert.strictEqual(got.body.state, 'expired', what);
        assert.strictEqual(got.body.purged, false, `${what}: the purge has not run`);
        assert.doesNotMatch(got.body.detail, /is deleted/, `${what}: not called deleted before it is`);
        assert.match(got.body.detail, /can no longer be read/, what);
    }

    // Expired during the read, the purge still to run: the same.
    const late = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    deliver(late);
    duringRead(s, 'listMessages', (id) => s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 second' WHERE id = ${id}`))
        .arm(late.body.burner.id);
    const lateGot = await s.get(`/api/v1/burners/${late.body.burner.id}/code`, { token: late.body.token });
    assert.strictEqual(lateGot.status, 410);
    assert.strictEqual(lateGot.body.purged, false);
    assert.doesNotMatch(lateGot.body.detail, /is deleted/);

    // Purged during the read (the row goes only after its mail and account): now it is deleted, and says so.
    const gone = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    deliver(gone);
    duringRead(s, 'messageBody', (id) => s.db.exec(sql`DELETE FROM mail_burners WHERE id = ${id}`))
        .arm(gone.body.burner.id);
    const goneGot = await s.get(`/api/v1/burners/${gone.body.burner.id}/code`, { token: gone.body.token });
    assert.strictEqual(goneGot.status, 410);
    assert.strictEqual(goneGot.body.purged, true);
    assert.match(goneGot.body.detail, /its mail is deleted/);
    assert.ok(!goneGot.text.includes('918273'));
});

test('no code says the state after the read, never one the answer contradicts', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    // A burner for one message takes a letter with no code: it is used now and will get none.
    const once = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h', first_message_only: true } });
    s.mail.deliver({ mailboxAddress: once.body.burner.address, to: once.body.burner.address, subject: 'Welcome', text: 'Thanks for joining.' });
    const used = await s.get(`/api/v1/burners/${once.body.burner.id}/code`, { as: alice });
    assert.strictEqual(used.status, 404);
    assert.strictEqual(used.body.code, 'mail.no_code');
    assert.strictEqual(used.body.state, 'consumed', 'the read that used it says so');
    assert.doesNotMatch(used.body.detail, /yet/, 'a used address is not still waiting');
    const again = await s.get(`/api/v1/burners/${once.body.burner.id}/code`, { as: alice });
    assert.strictEqual(again.body.state, 'consumed');

    // An empty burner whose time runs out during the read is expired (410), not "no code yet" with state expired.
    const empty = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    const { sql } = require('openvibe-sdk/db');
    duringRead(s, 'listMessages', (id) => s.db.exec(sql`UPDATE mail_burners SET expires_at = now() - interval '1 second' WHERE id = ${id}`))
        .arm(empty.body.burner.id);
    const late = await s.get(`/api/v1/burners/${empty.body.burner.id}/code`, { token: empty.body.token });
    assert.strictEqual(late.status, 410);
    assert.strictEqual(late.body.code, 'mail.burner_expired');
    assert.strictEqual(late.body.state, 'expired');
});

test('an agent gets an inbox, and the messages sent to it', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/agent-inboxes', { as: alice, json: { agent_id: 'Helper' } });
    assert.strictEqual(made.status, 201);
    const inbox = made.body.agent_inbox;
    assert.match(inbox.address, /^helper\.[a-z0-9]+@openvibe\.email$/);

    const again = await s.post('/api/v1/agent-inboxes', { as: alice, json: { agent_id: 'helper' } });
    assert.strictEqual(again.body.agent_inbox.id, inbox.id, 'the same agent gets the same inbox');

    const mailbox = await s.db.value('SELECT address FROM mail_mailboxes WHERE owner_subject = $1', [alice.subject]);
    s.mail.deliver({ mailboxAddress: mailbox, to: inbox.address, subject: 'A question', text: 'What is the weather?' });

    const messages = await s.get(`/api/v1/agent-inboxes/${inbox.id}/messages`, { as: alice });
    assert.strictEqual(messages.status, 200);
    assert.strictEqual(messages.body.messages.length, 1);
    assert.strictEqual(messages.body.messages[0].subject, 'A question');
    assert.strictEqual(messages.body.messages[0].preview, undefined, 'a list of messages carries no preview');
});

test('another person does not find an agent inbox', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    const bob = s.network.addUser('bob');

    const made = await s.post('/api/v1/agent-inboxes', { as: alice, json: { agent_id: 'helper' } });
    const seen = await s.get(`/api/v1/agent-inboxes/${made.body.agent_inbox.id}/messages`, { as: bob });
    assert.strictEqual(seen.status, 404);
});

test('no message body is ever written to a log line', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    const burner = made.body.burner;
    s.mail.deliver({
        mailboxAddress: burner.address,
        to: burner.address,
        subject: 'Your verification code',
        text: 'Your verification code is 918273. The secret phrase is hunter2 and nobody may read it.',
        html: '<p>Your verification code is 918273.</p>',
    });

    await s.get(`/api/v1/burners/${burner.id}/code`, { as: alice });
    await s.get(`/api/v1/burners/${burner.id}/messages`, { as: alice });

    const logs = s.logs().join('\n');
    assert.ok(logs.length >= 0);
    assert.ok(!logs.includes('hunter2'), 'the body of a message is not in a log line');
    assert.ok(!logs.includes('918273'), 'not even the code is in a log line');
});

test('a typed token is not a session', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');
    const typed = s.network.userToken(alice, { typ: 'mail.read' });

    const made = await s.post('/api/v1/masks', { bearer: typed, json: { label: 'Amazon' } });
    assert.strictEqual(made.status, 401);
});

test('a forged Delivered-To does not move an agent message to another inbox', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const a = (await s.post('/api/v1/agent-inboxes', { as: alice, json: { agent_id: 'alpha' } })).body.agent_inbox;
    const b = (await s.post('/api/v1/agent-inboxes', { as: alice, json: { agent_id: 'beta' } })).body.agent_inbox;
    const mailbox = await s.db.value('SELECT address FROM mail_mailboxes WHERE owner_subject = $1', [alice.subject]);
    s.mail.deliver({
        mailboxAddress: mailbox,
        to: a.address,
        subject: 'for alpha',
        text: 'Your code is 101010',
        headers: [
            { name: 'To', value: b.address },
            { name: 'Cc', value: b.address },
            { name: 'Delivered-To', value: b.address },
        ],
    });

    const alpha = await s.get(`/api/v1/agent-inboxes/${a.id}/messages`, { as: alice });
    assert.strictEqual(alpha.body.messages.length, 1);
    const beta = await s.get(`/api/v1/agent-inboxes/${b.id}/messages`, { as: alice });
    assert.deepStrictEqual(beta.body.messages, [], 'the forged headers name beta but the server delivered to alpha');
});

test('the messages API returns metadata and never a body or HTML', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const alice = s.network.addUser('alice');

    const made = await s.post('/api/v1/burners', { as: alice, json: { expires: '1h' } });
    const burner = made.body.burner;
    s.mail.deliver({
        mailboxAddress: burner.address,
        to: burner.address,
        subject: 'Your code',
        text: 'Your verification code is 121212',
        html: '<p>Your verification code is <b>121212</b></p>',
    });

    const list = await s.get(`/api/v1/burners/${burner.id}/messages`, { as: alice });
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(Object.keys(list.body.messages[0]).sort(), ['from', 'id', 'received_at', 'subject']);
    assert.ok(!('body' in list.body.messages[0]) && !('html' in list.body.messages[0]) && !('preview' in list.body.messages[0]));

    const code = await s.get(`/api/v1/burners/${burner.id}/code`, { as: alice });
    assert.strictEqual(code.status, 200);
    assert.strictEqual(code.body.code, '121212');
    assert.ok(!('body' in code.body) && !('text' in code.body) && !('html' in code.body));
});

test('the global anonymous-burner cap answers 503 with a clear code', async (t) => {
    const s = await boot({ env: {
        MAIL_MAX_LIVE_ANON_BURNERS: '2',
        MAIL_BURNERS_PER_IP_HOUR: '100',
    } });
    t.after(() => s.close());

    assert.strictEqual((await s.post('/api/v1/burners', { json: { expires: '10m' } })).status, 201);
    assert.strictEqual((await s.post('/api/v1/burners', { json: { expires: '10m' } })).status, 201);
    const over = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    assert.strictEqual(over.status, 503);
    assert.strictEqual(over.body.code, 'mail.burner_capacity');
});

test('the global cap holds when two account-less burners race for the last slot', async (t) => {
    const s = await boot({ env: {
        MAIL_MAX_LIVE_ANON_BURNERS: '1',
        MAIL_BURNERS_PER_IP_HOUR: '100',
    } });
    t.after(() => s.close());

    const [first, second] = await Promise.all([
        s.post('/api/v1/burners', { json: { expires: '10m' } }),
        s.post('/api/v1/burners', { json: { expires: '10m' } }),
    ]);
    assert.deepStrictEqual([first.status, second.status].sort(), [201, 503]);
});

test('anonymous burners are limited per IP as well as globally', async (t) => {
    const s = await boot({ env: {
        MAIL_MAX_LIVE_ANON_BURNERS: '100',
        MAIL_BURNERS_PER_IP_HOUR: '2',
    } });
    t.after(() => s.close());

    assert.strictEqual((await s.post('/api/v1/burners', { json: { expires: '10m' } })).status, 201);
    assert.strictEqual((await s.post('/api/v1/burners', { json: { expires: '10m' } })).status, 201);
    const over = await s.post('/api/v1/burners', { json: { expires: '10m' } });
    assert.strictEqual(over.status, 429);
    assert.strictEqual(over.body.code, 'mail.burner_rate');
});
