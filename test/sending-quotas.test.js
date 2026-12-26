'use strict';
/**
 * Each sending provider's own daily quota, read only (plan new 332: Setup's Email limits card shows it next to
 * Network's limits):
 *
 *   - Amazon SES's 24-hour send limit comes from its own GetAccount answer, signed, with nothing written or sent;
 *   - -1 is "no limit"; an answer without a number, a refusal or a slow provider is 'failed', never 0 or no limit;
 *   - the providers Mail sends through (the provider panel's rows) are read too, with their own sealed key;
 *   - a provider Mail cannot ask says so, and a key is never in the answer.
 */
const assert = require('assert');
const express = require('express');
const http = require('http');
const { testDb } = require('./helpers/db');
const { sql } = require('openvibe-sdk/db');
const { createSettings } = require('../server/config-store');
const outboundProviders = require('../server/domain/outbound-providers');

const USR = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3';
const KEKS = { current: 'k1', keys: { k1: Buffer.alloc(32, 9) } };
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const CONFIG = { inbound: { mx: [] }, outbound: { enabled: false, encryptionKey: 'unit-test-provider-kek' } };

const SES_ACCOUNT = { SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 12 }, ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: 'HEALTHY' };

function stubFetch(answers, calls) {
    return async (url, options = {}) => {
        const href = String(url);
        calls.push({ url: href, method: options.method || 'GET', headers: options.headers || {}, signal: options.signal });
        const entry = answers[href];
        if (typeof entry === 'function') return entry(options);
        if (!entry) throw new Error(`no answer for ${href}`);
        const status = entry.status || 200;
        return { ok: status < 400, status, async json() { return entry.body; } };
    };
}

async function make({ answers = {}, config = CONFIG } = {}) {
    const calls = [];
    const db = (await testDb()).db;
    const settings = createSettings({ db, config, env: {}, keks: KEKS, log: quiet, fetchImpl: stubFetch(answers, calls) });
    await settings.ready;
    const actor = { type: 'user', id: USR };
    const set = async (values, secrets = {}) => {
        if (Object.keys(values).length) await settings.stores.sending.apply(values, { actor });
        for (const [key, value] of Object.entries(secrets)) await settings.stores.sending.setSecret(key, value, { actor });
    };
    return { db, settings, calls, set };
}

const byKey = (answer) => Object.fromEntries(answer.providers.map((item) => [`${item.source}/${item.id}`, item]));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('Amazon SES in Setup reports its own 24-hour limit, read with one signed GET', async () => {
    const { settings, calls, set } = await make({ answers: { 'https://email.eu-west-1.amazonaws.com/v2/email/account': { body: SES_ACCOUNT } } });
    await set({ ses_region: 'eu-west-1' }, { ses_access_key_id: 'AKIA-quota-sentinel', ses_secret_access_key: 'wJalr-quota-sentinel', postmark_server_token: 'pm-quota-sentinel' });
    const answer = await settings.quotas();
    const ses = byKey(answer)['setup/ses'];
    assert.strictEqual(ses.state, 'reported', ses.message);
    assert.deepStrictEqual([ses.daily_limit, ses.unlimited, ses.sent_last_24h, ses.per_second, ses.sandbox, ses.sending_enabled, ses.enforcement], [50000, false, 12, 14, false, true, 'HEALTHY']);
    assert.strictEqual(ses.message, 'Amazon SES says: at most 50000 emails in 24 hours. 12 sent in the last 24 hours.');
    assert.strictEqual(byKey(answer)['setup/postmark'].state, 'not_reported', 'a provider Mail cannot ask says so');
    assert.strictEqual(byKey(answer)['setup/resend'].state, 'not_set_up');
    assert.strictEqual(answer.read_only, true);
    assert.strictEqual(answer.outbound_enabled, false, 'outbound stays off and the answer says so');
    assert.strictEqual(answer.outbound_read, true);
    assert.strictEqual(calls.length, 1, 'one read, nothing else');
    assert.strictEqual(calls[0].method, 'GET');
    assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIA-quota-sentinel\/\d{8}\/eu-west-1\/ses\/aws4_request, SignedHeaders=host;x-amz-date, /);
    assert.ok(!JSON.stringify(answer).includes('sentinel'), 'no key in the answer');
});

test('-1 is no limit; a sandbox account says so; an answer without a number is a failure, not 0 or no limit', async () => {
    const url = 'https://email.us-east-1.amazonaws.com/v2/email/account';
    const answers = { [url]: { body: { SendQuota: { Max24HourSend: -1, MaxSendRate: 1, SentLast24Hours: 0 }, ProductionAccessEnabled: false } } };
    const { settings, set } = await make({ answers });
    await set({ ses_region: 'us-east-1' }, { ses_access_key_id: 'AKIA-quota-sentinel', ses_secret_access_key: 'wJalr-quota-sentinel' });
    let ses = byKey(await settings.quotas())['setup/ses'];
    assert.deepStrictEqual([ses.state, ses.daily_limit, ses.unlimited, ses.sandbox, ses.sending_enabled], ['reported', null, true, true, null]);
    assert.strictEqual(ses.message, 'Amazon SES says: no daily limit. 0 sent in the last 24 hours.');

    for (const body of [{}, { SendQuota: {} }, { SendQuota: { Max24HourSend: '200' } }, { SendQuota: { Max24HourSend: -5 } }, null]) {
        answers[url] = { body };
        ses = byKey(await settings.quotas())['setup/ses'];
        assert.strictEqual(ses.state, 'failed', `${JSON.stringify(body)} is not a limit`);
        assert.strictEqual(ses.daily_limit, undefined);
        assert.strictEqual(ses.unlimited, undefined);
    }

    answers[url] = { status: 403, body: { message: 'The security token AKIA-quota-sentinel is not valid' } };
    ses = byKey(await settings.quotas())['setup/ses'];
    assert.strictEqual(ses.state, 'failed');
    assert.strictEqual(ses.message, 'Could not read the limit: The security token [redacted] is not valid');
});

test('an account Amazon SES has paused is not shown as a full allowance, in Setup and in the provider rows', async () => {
    const url = 'https://email.eu-west-1.amazonaws.com/v2/email/account';
    const paused = { SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 3 }, ProductionAccessEnabled: true, SendingEnabled: false, EnforcementStatus: 'SHUTDOWN' };
    const { db, settings, set } = await make({ answers: { [url]: { body: paused } } });
    await set({ ses_region: 'eu-west-1' }, { ses_access_key_id: 'AKIA-quota-sentinel', ses_secret_access_key: 'wJalr-quota-sentinel' });
    await outboundProviders.save({ db, config: CONFIG, input: { id: 'ses_main', adapter: 'ses', name: 'SES main', settings: { region: 'eu-west-1' },
        password: JSON.stringify({ accessKeyId: 'AKIA-row-sentinel', secretAccessKey: 'row-secret-sentinel' }) } });
    const rows = byKey(await settings.quotas());
    for (const [key, name] of [['setup/ses', 'Amazon SES'], ['outbound/ses_main', 'SES main']]) {
        const entry = rows[key];
        assert.deepStrictEqual([entry.state, entry.sending_enabled, entry.enforcement], ['reported', false, 'SHUTDOWN'], key);
        assert.strictEqual(entry.message, `${name} says: sending is paused (SHUTDOWN), so nothing can be sent now. When it is on again: at most 50000 emails in 24 hours. 3 sent in the last 24 hours.`, key);
    }
});

test('a provider that does not answer in 5 seconds is a failed line, and the rest still answer', async () => {
    const url = 'https://email.eu-west-1.amazonaws.com/v2/email/account';
    const answers = { [url]: (options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason))) };
    const { settings, set } = await make({ answers });
    await set({ ses_region: 'eu-west-1' }, { ses_access_key_id: 'AKIA-quota-sentinel', ses_secret_access_key: 'wJalr-quota-sentinel' });
    const started = Date.now();
    const alive = setInterval(() => {}, 1000);   // AbortSignal.timeout's timer does not keep a bare test process up
    const answer = await settings.quotas().finally(() => clearInterval(alive));
    const took = Date.now() - started;
    assert.ok(took >= 4500 && took < 7500, `under Network's 8 s wait (took ${took} ms)`);
    assert.strictEqual(byKey(answer)['setup/ses'].state, 'failed');
    assert.strictEqual(byKey(answer)['setup/postmark'].state, 'not_set_up');
});

test('the providers Mail sends through are read with their own sealed key; a key that cannot be opened is a failure', async () => {
    const answers = { 'https://email.eu-central-1.amazonaws.com/v2/email/account': { body: { ...SES_ACCOUNT, SendQuota: { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 3 }, ProductionAccessEnabled: false } } };
    const { db, settings, calls } = await make({ answers });
    await outboundProviders.save({ db, config: CONFIG, input: { id: 'ses_main', adapter: 'ses', name: 'SES main', settings: { region: 'eu-central-1' },
        password: JSON.stringify({ accessKeyId: 'AKIA-row-sentinel', secretAccessKey: 'row-secret-sentinel' }) } });
    await outboundProviders.save({ db, config: CONFIG, input: { id: 'relay', adapter: 'smtp', name: 'Relay', host: 'smtp.example.com', password: 'relay-sentinel' } });
    await outboundProviders.save({ db, config: CONFIG, input: { id: 'ses_empty', adapter: 'ses', name: 'SES empty', settings: { region: 'eu-central-1' } } });
    const before = await db.many(sql`SELECT id, enabled, updated_at FROM mail_outbound_providers ORDER BY id`);

    const answer = await settings.quotas();
    const rows = byKey(answer);
    assert.deepStrictEqual([rows['outbound/ses_main'].state, rows['outbound/ses_main'].daily_limit, rows['outbound/ses_main'].sandbox, rows['outbound/ses_main'].enabled],
        ['reported', 200, true, false]);
    assert.strictEqual(rows['outbound/relay'].state, 'not_reported');
    assert.strictEqual(rows['outbound/ses_empty'].state, 'not_set_up');
    assert.match(calls[0].headers.authorization, /Credential=AKIA-row-sentinel\/\d{8}\/eu-central-1\//, 'the row\'s key and its region');
    assert.ok(!JSON.stringify(answer).includes('sentinel'));
    assert.deepStrictEqual(await db.many(sql`SELECT id, enabled, updated_at FROM mail_outbound_providers ORDER BY id`), before, 'nothing is written');

    const noKek = createSettings({ db, config: { ...CONFIG, outbound: { enabled: false } }, env: {}, keks: KEKS, log: quiet, fetchImpl: stubFetch(answers, []) });
    await noKek.ready;
    const sealed = byKey(await noKek.quotas())['outbound/ses_main'];
    assert.deepStrictEqual([sealed.state, sealed.message], ['failed', 'Could not read the limit: the saved key could not be opened.']);
});

test('a sending list that cannot be read says so instead of listing none', async () => {
    const { db, settings } = await make();
    await db.exec(sql`ALTER TABLE mail_outbound_providers RENAME TO mail_outbound_providers_gone`);
    const answer = await settings.quotas();
    assert.strictEqual(answer.outbound_read, false);
    assert.ok(answer.providers.every((item) => item.source === 'setup'));
});

test('GET /internal/config/mail.sending/quotas answers behind the config guard, with no-store', async () => {
    const { settings, set } = await make({ answers: { 'https://email.eu-west-1.amazonaws.com/v2/email/account': { body: SES_ACCOUNT } } });
    await set({ ses_region: 'eu-west-1' }, { ses_access_key_id: 'AKIA-quota-sentinel', ses_secret_access_key: 'wJalr-quota-sentinel' });
    const app = express();
    let guarded = 0;
    settings.mount(app, { guard: (req, res, next) => { guarded += 1; return req.get('x-test-allow') ? next() : res.status(403).json({}); }, log: quiet });
    const server = await new Promise((resolve) => { const s = http.createServer(app); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/internal/config/mail.sending/quotas`;
    try {
        assert.strictEqual((await fetch(base)).status, 403, 'the guard decides');
        const res = await fetch(base, { headers: { 'x-test-allow': '1' } });
        const body = await res.json();
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        assert.strictEqual(byKey(body)['setup/ses'].daily_limit, 50000);
        assert.strictEqual(guarded, 2);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`ok — ${t.name}`);
        } catch (err) {
            failed += 1;
            console.error(`not ok — ${t.name}`);
            console.error(String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n'));
        }
    }
    console.log(`${tests.length - failed}/${tests.length} checks passed`);
    process.exit(failed ? 1 : 0);
})();
