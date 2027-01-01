'use strict';
// The signed-in "Your addresses" list on the page (public/js/mail.js): each burner says when it expires, a person at
// the live-burner limit is told so in plain words (not the server's error text), and an address made on the page
// joins the list straight away. mail.js runs here with a stand-in page, fetch and clock. The /me/mail answers below use
// the server's own words: a burner that still takes mail is `live` (server/domain/burners.js stateOf), not `active`.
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
        disabled: false,
        className: '',
        children: [],
        _text: '',
        get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join(' ') : this._text; },
        set textContent(v) { this._text = String(v); this.children = []; },
        appendChild(c) { this.children.push(c); return c; },
        addEventListener: (type, fn) => { listeners[type] = fn; },
        click: () => listeners.click && listeners.click.call(el),
        querySelector: () => element(),
    };
    return el;
}

function page({ kept = null, cookie = 'ov_token=abc' } = {}) {
    const els = {};
    const pick = (sel) => {
        const name = sel.replace(/^\[data-mail-|\]$/g, '');
        if (!els[name]) els[name] = element();
        return els[name];
    };
    const root = element();
    root.querySelector = (sel) => {
        if (sel === '[data-mail-start]') {
            const start = pick(sel);
            start.querySelector = () => pick('[data-mail-button]');
            return start;
        }
        return pick(sel);
    };
    const mine = element();
    mine.hidden = true;
    mine.querySelector = pick;
    const clock = Date.parse('2026-12-22T10:00:00Z');
    const pending = [];
    const store = new Map();
    if (kept) store.set('ov_mail_burner', JSON.stringify(kept));
    const context = {
        document: {
            hidden: false,
            cookie,
            querySelector: (sel) => (sel === '[data-mail-burner]' ? root : sel === '[data-mail-mine]' ? mine : null),
            createElement: () => element(),
            addEventListener: () => {},
        },
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: (k) => store.delete(k),
        },
        navigator: {},
        Date: class extends Date {
            constructor(...a) { super(...(a.length ? a : [clock])); }
            static now() { return clock; }
        },
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: () => 0,
        encodeURIComponent,
        JSON,
        isNaN,
        Promise,
        fetch: (url, opts) => new Promise((resolve) => pending.push({ url, opts, resolve })),
    };
    vm.runInNewContext(src, context);
    return {
        els,
        mine,
        pending,
        store,
        take(pred) {
            const i = pending.findIndex(pred);
            assert.ok(i >= 0, 'the page asked');
            return pending.splice(i, 1)[0];
        },
        answer(entry, status, body, headers = {}) {
            const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
            entry.resolve({
                ok: status >= 200 && status < 300, status, json: async () => body,
                headers: { get: (k) => (h.has(String(k).toLowerCase()) ? h.get(String(k).toLowerCase()) : null) },
            });
        },
    };
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
const at = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function burner(id, expiresAt, state) {
    return {
        burner: { id, address: `${id}@burn1.openvibe.email`, expires_at: expiresAt },
        address: `${id}@burn1.openvibe.email`,
        purpose: null,
        state,
        counts: { messages: 0 },
    };
}

test('each burner in the signed-in list says when it expires', async () => {
    const p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: [
            burner('live1', '2026-12-22T10:42:00.000Z', 'live'),
            burner('gone1', '2026-12-22T09:30:00.000Z', 'expired'),
        ],
    });
    await flush();
    assert.strictEqual(p.mine.hidden, false);
    const rows = p.els['mine-list'].children;
    assert.strictEqual(rows.length, 2);
    const meta = (row) => row.children[2].textContent;
    assert.match(meta(rows[0]), new RegExp(`expires ${at('2026-12-22T10:42:00.000Z')}$`));
    assert.match(meta(rows[1]), new RegExp(`expired ${at('2026-12-22T09:30:00.000Z')}$`));
});

test('at five live burners the person is told so, with the time one frees up, not the server text', async () => {
    const p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: ['b1', 'b2', 'b3', 'b4', 'b5'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live')),
    });
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, {
        code: 'mail.burner_limit', detail: 'a person may have 5 burners alive at once',
    });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: ['b1', 'b2', 'b3', 'b4', 'b5'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live')),
    });
    await flush();
    const said = p.els.problem.textContent;
    assert.strictEqual(p.els.problem.hidden, false);
    assert.doesNotMatch(said, /a person may have/);
    assert.match(said, /You already have 5 live addresses/);
    assert.ok(said.includes(at('2026-12-22T10:46:00.000Z')), `the first to expire is named: ${said}`);
});

test('a signed-in address made on the page joins the list at once', async () => {
    const p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [] });
    await flush();
    assert.strictEqual(p.els['mine-list'].children.length, 0);
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 201, {
        burner: { id: 'new1', address: 'new1@burn1.openvibe.email', expires_at: '2026-12-22T10:10:00.000Z' }, token: null,
    });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [burner('new1', '2026-12-22T10:10:00.000Z', 'live')] });
    await flush();
    const rows = p.els['mine-list'].children;
    assert.strictEqual(rows.length, 1, 'the list is drawn again, not added to');
    assert.strictEqual(rows[0].children[0].textContent, 'new1@burn1.openvibe.email');
});

test('a live burner is shown as on, in the server\'s word, and a used or expired one is not', async () => {
    const p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: [
            burner('live1', '2026-12-22T10:42:00.000Z', 'live'),
            burner('used1', '2026-12-22T10:45:00.000Z', 'consumed'),
            burner('gone1', '2026-12-22T09:30:00.000Z', 'expired'),
        ],
    });
    await flush();
    const [live, used, gone] = p.els['mine-list'].children;
    assert.strictEqual(live.children[1].textContent, 'Live');
    assert.match(live.children[1].className, /\bis-on\b/);
    assert.strictEqual(used.children[1].textContent, 'Used');
    assert.doesNotMatch(used.children[1].className, /is-on/);
    assert.doesNotMatch(used.children[2].textContent, /expire/, 'a used address is not said to expire');
    assert.doesNotMatch(gone.children[1].className, /is-on/);
});

test('at the limit only live burners are counted, as the server counts them', async () => {
    const p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [] });
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text' });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: [
            ...['b1', 'b2', 'b3', 'b4', 'b5'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live')),
            burner('used1', '2026-12-22T10:20:00.000Z', 'consumed'),
            burner('gone1', '2026-12-22T09:30:00.000Z', 'expired'),
        ],
    });
    await flush();
    const said = p.els.problem.textContent;
    assert.match(said, /You already have 5 live addresses/);
    assert.ok(said.includes(at('2026-12-22T10:46:00.000Z')), `the first live one to expire is named: ${said}`);
    assert.ok(!said.includes(at('2026-12-22T10:20:00.000Z')), 'a used address frees nothing up');
});

test('a 409 before the first list has arrived, or after it failed, still names the count and the time', async () => {
    const five = { burners: ['b1', 'b2', 'b3', 'b4', 'b5'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live')) };
    // The click comes before the first /me/mail answer.
    let p = page();
    const first = p.take((x) => x.url === '/api/v1/me/mail');
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text' });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, five);
    await flush();
    assert.match(p.els.problem.textContent, /You already have 5 live addresses/);
    assert.ok(p.els.problem.textContent.includes(at('2026-12-22T10:46:00.000Z')));
    p.answer(first, 200, { burners: [] });
    await flush();
    assert.strictEqual(p.els['mine-list'].children.length, 5, 'the older answer, arriving last, is not drawn over the newer');

    // The first /me/mail failed.
    p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 500, {});
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text' });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, five);
    await flush();
    assert.match(p.els.problem.textContent, /You already have 5 live addresses/);

    // The read after the 409 fails too: no count or time is made up, and the server's text is not shown.
    p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, five);
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text' });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 500, {});
    await flush();
    assert.match(p.els.problem.textContent, /as many live addresses as you can have at once/);
    assert.doesNotMatch(p.els.problem.textContent, /server text/);
});

test('reads of the list that overlap are drawn in order: an older answer never replaces a newer one', async () => {
    const p = page();
    const first = p.take((x) => x.url === '/api/v1/me/mail');
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 201, {
        burner: { id: 'new1', address: 'new1@burn1.openvibe.email', expires_at: '2026-12-22T10:10:00.000Z' }, token: null,
    });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [burner('new1', '2026-12-22T10:10:00.000Z', 'live')] });
    await flush();
    p.answer(first, 200, { burners: [] });
    await flush();
    const rows = p.els['mine-list'].children;
    assert.strictEqual(rows.length, 1, 'the newer list stays');
    assert.strictEqual(rows[0].children[0].textContent, 'new1@burn1.openvibe.email');
});

test('a kept signed-in address that this browser may no longer open is not called expired', async () => {
    // Made while signed in (no token of its own), then the person signed out or another account signed in: the server
    // answers 404 mail.not_found, never saying whose it is.
    const kept = { id: 'bnr_S', address: 's@burn1.openvibe.email', expires_at: '2026-12-22T10:08:00.000Z', token: null };
    const p = page({ kept, cookie: '' });
    assert.strictEqual(p.els.box.hidden, false, 'the kept address is shown');
    p.answer(p.take((x) => x.url === '/api/v1/burners/bnr_S/code'), 404, { code: 'mail.not_found' },
        { Date: 'Tue, 22 Dec 2026 10:01:00 GMT' });
    await flush();
    const said = p.els.problem.textContent;
    assert.strictEqual(p.els.box.hidden, true);
    assert.doesNotMatch(said, /expired|deleted/);
    assert.match(said, /not signed in here/);
    // Nothing on the page reads this address's code again (it is forgotten here, and the list's rows do not open
    // it), so the page does not promise the code after signing in: it names where the owner does find it.
    assert.doesNotMatch(said, /read its code/);
    assert.match(said, /under "Your addresses" once signed in/);
    assert.strictEqual(p.store.has('ov_mail_burner'), false, 'it is forgotten on this device');

    // A guest's address (with its token) that the server no longer knows is still ended as before.
    const guest = page({ kept: { ...kept, token: 'mbt_g' }, cookie: '' });
    guest.answer(guest.take((x) => x.url === '/api/v1/burners/bnr_S/code'), 404, { code: 'mail.not_found' });
    await flush();
    assert.match(guest.els.problem.textContent, /has expired/);
});

test('without a usable server date the unavailable-address notice does not guess from the device clock', async () => {
    // The stand-in device is at 10:00. Expiry is at 10:08; the response has no usable server clock.
    const kept = { id: 'bnr_N', address: 'n@burn1.openvibe.email', expires_at: '2026-12-22T10:08:00.000Z', token: null };
    for (const headers of [{}, { Date: '' }, { Date: 'not a date' }]) {
        const p = page({ kept });
        p.answer(p.take((x) => x.url === '/api/v1/burners/bnr_N/code'), 404, { code: 'mail.not_found' }, headers);
        await flush();
        const said = p.els.problem.textContent;
        assert.strictEqual(said, 'That address is no longer available here. It may have expired. If it is still active, its owner can find it under "Your addresses" once signed in.');
        assert.strictEqual(p.els.box.hidden, true);
        assert.strictEqual(p.store.has('ov_mail_burner'), false);
    }
});

test('a kept signed-in address the server has expired and purged is called expired, even on a slow device clock', async () => {
    // The device's clock (10:00) is behind the server's: by the server's clock (its Date header, 10:09) the address
    // expired at 10:08 and the purge has removed it, so its owner, still signed in, gets 404 mail.not_found. That is
    // an expiry, not another account's address.
    const kept = { id: 'bnr_P', address: 'p@burn1.openvibe.email', expires_at: '2026-12-22T10:08:00.000Z', token: null };
    const p = page({ kept });
    p.answer(p.take((x) => x.url === '/api/v1/burners/bnr_P/code'), 404, { code: 'mail.not_found' },
        { Date: 'Tue, 22 Dec 2026 10:09:00 GMT' });
    await flush();
    const said = p.els.problem.textContent;
    assert.strictEqual(p.els.box.hidden, true);
    assert.match(said, /has expired/);
    assert.doesNotMatch(said, /not signed in here/);

    // The same 404 while the server's clock says it still has time: another account's (or nobody's) session.
    const other = page({ kept });
    other.answer(other.take((x) => x.url === '/api/v1/burners/bnr_P/code'), 404, { code: 'mail.not_found' },
        { Date: 'Tue, 22 Dec 2026 10:01:00 GMT' });
    await flush();
    assert.match(other.els.problem.textContent, /not signed in here/);

    // The existing one-second allowance for a whole-second Date header is unchanged.
    for (const [date, expected] of [
        ['Tue, 22 Dec 2026 10:07:58 GMT', /not signed in here/],
        ['Tue, 22 Dec 2026 10:07:59 GMT', /has expired/],
        ['Tue, 22 Dec 2026 10:08:00 GMT', /has expired/],
    ]) {
        const near = page({ kept });
        near.answer(near.take((x) => x.url === '/api/v1/burners/bnr_P/code'), 404, { code: 'mail.not_found' }, { Date: date });
        await flush();
        assert.match(near.els.problem.textContent, expected);
    }
});

test('a burner that stops taking mail between the 409 and the read after it is room now, not "the most"', async () => {
    // Five were live when the server counted (409, limit 5); by the read that follows, the first expired (or took its
    // one message). Saying "4 live addresses, the most you can have" and naming a later time would be false.
    const four = ['b2', 'b3', 'b4', 'b5'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live'));
    let p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [] });
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text', limit: 5 });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, {
        burners: [burner('b1', '2026-12-22T10:00:00.000Z', 'expired'), burner('u1', '2026-12-22T10:30:00.000Z', 'consumed'), ...four],
    });
    await flush();
    let said = p.els.problem.textContent;
    assert.doesNotMatch(said, /the most you can have/);
    assert.ok(!said.includes(at('2026-12-22T10:47:00.000Z')), `no later time is named: ${said}`);
    assert.match(said, /room for another now/);

    // The limit was lowered below what the person has (7 live, limit 5): another can be made only once three have
    // expired, so the third expiry is named, not the first.
    const seven = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'].map((id, i) => burner(id, `2026-12-22T10:${50 - i}:00.000Z`, 'live'));
    p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [] });
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text', limit: 5 });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: seven });
    await flush();
    said = p.els.problem.textContent;
    assert.match(said, /You already have 7 live addresses/);
    assert.doesNotMatch(said, /the most you can have/);
    assert.ok(said.includes(at('2026-12-22T10:46:00.000Z')), `the third to expire is named: ${said}`);
    assert.ok(!said.includes(at('2026-12-22T10:44:00.000Z')), `not the first: ${said}`);

    // A server without the limit in its 409 (the release before this one): as before, the count and the first expiry.
    p = page();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: [] });
    await flush();
    p.els.button.click();
    p.answer(p.take((x) => x.url === '/api/v1/burners'), 409, { code: 'mail.burner_limit', detail: 'server text' });
    await flush();
    p.answer(p.take((x) => x.url === '/api/v1/me/mail'), 200, { burners: four });
    await flush();
    said = p.els.problem.textContent;
    assert.match(said, /You already have 4 live addresses/);
    assert.ok(said.includes(at('2026-12-22T10:47:00.000Z')));
});
