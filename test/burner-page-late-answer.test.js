'use strict';
// The page's ten-minute address (public/js/mail.js) asks for its code every few seconds. An answer that comes back
// after the page has moved on (address A expired on this device, and the person made B) is about A: it must neither
// expire B (a late 410) nor paint A's code into B's box. mail.js runs here with a stand-in page, fetch, clock and
// timers that only fire when the test says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'mail.js'), 'utf8');

function element() {
    const listeners = {};
    const el = {
        hidden: false,
        textContent: '',
        disabled: false,
        addEventListener: (type, fn) => { listeners[type] = fn; },
        click: () => listeners.click && listeners.click.call(el),
        querySelector: () => button,
    };
    return el;
}
const button = element();

function page({ kept }) {
    const els = {};
    const root = element();
    root.querySelector = (sel) => {
        if (sel === '[data-mail-start]') {
            if (!els.start) { els.start = element(); els.start.querySelector = () => els.button; }
            return els.start;
        }
        const name = sel.replace(/^\[data-mail-|\]$/g, '');
        if (!els[name]) els[name] = element();
        return els[name];
    };
    els.button = element();
    const store = new Map();
    if (kept) store.set('ov_mail_burner', JSON.stringify(kept));
    let clock = Date.parse('2026-12-22T10:00:00Z');
    const intervals = new Map();
    let nextId = 1;
    const pending = [];
    const context = {
        document: {
            hidden: false,
            querySelector: (sel) => (sel === '[data-mail-burner]' ? root : null),
        },
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: (k) => store.delete(k),
        },
        navigator: {},
        Date: class extends Date { static now() { return clock; } },
        setInterval: (fn) => { const id = nextId++; intervals.set(id, fn); return id; },
        clearInterval: (id) => intervals.delete(id),
        setTimeout: () => 0,
        encodeURIComponent,
        JSON,
        fetch: (url, opts) => new Promise((resolve) => pending.push({ url, opts, resolve })),
    };
    vm.runInNewContext(src, context);
    return {
        els,
        store,
        pending,
        advance(ms) { clock += ms; for (const fn of [...intervals.values()]) fn(); },
        answer(entry, status, body) {
            entry.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
        },
    };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

/** A is shown with a code request out; A runs out on this device; the person makes B. */
async function aThenB() {
    const a = { id: 'bnr_A', address: 'a@burn1.openvibe.email', expires_at: '2026-12-22T10:10:00.000Z', token: 'mbt_a' };
    const p = page({ kept: a });
    const askA = p.pending.find((x) => x.url.includes('bnr_A/code'));
    assert.ok(askA, 'A asked for its code');
    p.advance(10 * 60 * 1000);
    assert.strictEqual(p.els.box.hidden, true, 'A expired on this device');
    p.els.button.click();
    const made = p.pending.find((x) => x.url === '/api/v1/burners');
    p.answer(made, 201, { burner: { id: 'bnr_B', address: 'b@burn2.openvibe.email', expires_at: '2026-12-22T10:20:00.000Z' }, token: 'mbt_b' });
    await flush();
    assert.strictEqual(p.els.address.textContent, 'b@burn2.openvibe.email', 'B is shown');
    assert.strictEqual(p.els.box.hidden, false);
    return { p, askA };
}

test('a late 410 about an expired address does not clear the live one', async () => {
    const { p, askA } = await aThenB();
    p.answer(askA, 410, { code: 'mail.burner_expired', state: 'expired' });
    await flush();
    assert.strictEqual(p.els.box.hidden, false, 'B is still shown');
    assert.strictEqual(p.els.address.textContent, 'b@burn2.openvibe.email');
    assert.strictEqual(JSON.parse(p.store.get('ov_mail_burner')).id, 'bnr_B', 'B is still kept in this browser');
    assert.ok(p.els.problem.hidden || !p.els.problem.textContent, 'no "expired" message over B');
});

test('a late 404 about an expired address does not clear the live one', async () => {
    const { p, askA } = await aThenB();
    p.answer(askA, 404, { code: 'mail.not_found' });
    await flush();
    assert.strictEqual(p.els.box.hidden, false, 'B is still shown');
    assert.strictEqual(JSON.parse(p.store.get('ov_mail_burner')).id, 'bnr_B');
});

test('a late code from an expired address is not painted into the live one', async () => {
    const { p, askA } = await aThenB();
    p.answer(askA, 200, { code: '918273', from: 'x@example.com', received_at: '2026-12-22T10:05:00Z' });
    await flush();
    assert.notStrictEqual(p.els['code-text'].textContent, '918273', 'A\'s code is not shown as B\'s');
    assert.strictEqual(p.els.code.hidden, true);
});

test('the shown address still expires on its own 410', async () => {
    const { p } = await aThenB();
    const askB = p.pending.find((x) => x.url.includes('bnr_B/code'));
    assert.ok(askB, 'B asked for its code');
    p.answer(askB, 410, { code: 'mail.burner_expired', state: 'expired' });
    await flush();
    assert.strictEqual(p.els.box.hidden, true, 'B is gone');
    assert.strictEqual(p.store.has('ov_mail_burner'), false);
    assert.match(p.els.problem.textContent, /expired/);
});

test('an expired address is called deleted only when the server says the purge has deleted it', async () => {
    const kept = () => ({ id: 'bnr_A', address: 'a@burn1.openvibe.email', expires_at: '2026-12-22T10:10:00.000Z', token: 'mbt_a' });

    // 410 with the purge still to run: out of reach, its deletion still to come.
    let p = page({ kept: kept() });
    p.answer(p.pending.find((x) => x.url.includes('bnr_A/code')), 410, { code: 'mail.burner_expired', state: 'expired', purged: false });
    await flush();
    assert.strictEqual(p.els.box.hidden, true);
    assert.doesNotMatch(p.els.problem.textContent, /is deleted/);
    assert.match(p.els.problem.textContent, /can no longer be read/);

    // 410 that says the purge has run: deleted.
    p = page({ kept: kept() });
    p.answer(p.pending.find((x) => x.url.includes('bnr_A/code')), 410, { code: 'mail.burner_expired', state: 'expired', purged: true });
    await flush();
    assert.match(p.els.problem.textContent, /its mail is deleted/);

    // This device's clock alone, or a 404, cannot say the mail is deleted.
    p = page({ kept: kept() });
    p.advance(10 * 60 * 1000);
    assert.strictEqual(p.els.box.hidden, true);
    assert.doesNotMatch(p.els.problem.textContent, /is deleted/);
    p = page({ kept: kept() });
    p.answer(p.pending.find((x) => x.url.includes('bnr_A/code')), 404, { code: 'mail.not_found' });
    await flush();
    assert.strictEqual(p.els.box.hidden, true);
    assert.doesNotMatch(p.els.problem.textContent, /is deleted/);
});
