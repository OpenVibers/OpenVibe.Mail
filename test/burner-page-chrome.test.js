'use strict';
/**
 * "Get a 10-minute address" in a real browser, for a guest and for a signed-in person. The person's address has no token of its own (the session
 * opens it), and the page took that for a failure: everyone signed in read "No address was made" while one was (2026-12-07).
 *   node --test test/burner-page-chrome.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/boot');

test('a guest and a signed-in person both see the address they asked for', { skip: process.env.OV_SKIP_BROWSER === '1' || !h.findChrome() ? 'no Chrome' : false }, async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-mail-burner-'));
    const browser = await h.launch({ tmpDir: tmp });
    t.after(async () => { await browser.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
    const alice = s.network.userToken(s.network.addUser('alice'));
    for (const who of ['guest', 'alice']) {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await p.goto(`${s.base}/`, { maxMs: 8000 });
        // the page's own requests carry the person, as its session cookie does on openvibe.email
        if (who === 'alice') await p.evaluate(`(() => { const f = window.fetch; window.fetch = (u, o = {}) => f(u, { ...o, headers: { ...o.headers, Authorization: 'Bearer ${alice}' } }); })()`);
        await p.evaluate('document.querySelector("[data-mail-start] button").click()');
        const end = Date.now() + 8000;
        let seen;
        do {
            seen = await p.evaluate(`(() => { const q = (x) => document.querySelector('[data-mail-' + x + ']'); return { box: !q('box').hidden, address: q('address').textContent, problem: q('problem').hidden ? '' : q('problem').textContent, kept: JSON.parse(localStorage.getItem('ov_mail_burner') || 'null') }; })()`);
            if (seen.box || seen.problem) break;
            await new Promise((ok) => setTimeout(ok, 60));
        } while (Date.now() < end);
        assert.strictEqual(seen.problem, '', `${who}: no complaint`);
        assert.ok(seen.box && /@/.test(seen.address), `${who}: the address is shown`);
        assert.strictEqual(!!seen.kept.token, who === 'guest', `${who}: only a guest's address needs a token`);
        const code = await p.evaluate(`fetch('/api/v1/burners/' + JSON.parse(localStorage.getItem('ov_mail_burner')).id + '/code', { headers: ${who === 'guest' ? "{ 'x-mail-burner-token': JSON.parse(localStorage.getItem('ov_mail_burner')).token }" : '{}'} }).then((r) => r.json()).then((j) => j.code)`);
        assert.strictEqual(code, 'mail.no_code', `${who}: it can be read, and no code is there yet`);
        await p.close();
    }
});
