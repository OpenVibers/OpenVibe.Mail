/* OpenVibe.Email's page (Opus, 11-07): a ten-minute address that shows its code, for anyone, and a signed-in person's
 * own addresses. Everything is real: the address is made by POST /api/v1/burners and its code read from
 * GET /api/v1/burners/:id/code with the burner's own token (a guest's) or the session (a signed-in person's), kept in this
 * browser until the address expires. Nothing
 * here sends mail, and no message body is ever shown: only the code, the sender and the time. */
(function () {
    'use strict';
    var KEY = 'ov_mail_burner';
    var root = document.querySelector('[data-mail-burner]');
    if (!root) return;
    var start = root.querySelector('[data-mail-start]');
    var box = root.querySelector('[data-mail-box]');
    var addr = root.querySelector('[data-mail-address]');
    var copy = root.querySelector('[data-mail-copy]');
    var left = root.querySelector('[data-mail-left]');
    var wait = root.querySelector('[data-mail-wait]');
    var codeBox = root.querySelector('[data-mail-code]');
    var codeText = root.querySelector('[data-mail-code-text]');
    var codeFrom = root.querySelector('[data-mail-code-from]');
    var codeCopy = root.querySelector('[data-mail-code-copy]');
    var problem = root.querySelector('[data-mail-problem]');
    var poll = null, tick = null, current = null;
    // The signed-in list below fills these in: the person's burners as /me/mail last gave them, and a way to read it
    // again (after this page makes one, or when the server says the limit is reached). refreshMine's promise says
    // whether the list now holds an answer at least as new as that read; it never rejects.
    var myBurners = null, refreshMine = function () { return Promise.resolve(false); };
    var attempt = 0;

    // A time on this device's clock: "14:05" today, "Dec 23, 14:05" on another day.
    function when(iso) {
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        var hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return d.toDateString() === new Date(Date.now()).toDateString() ? hm
            : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + hm;
    }
    // A signed-in person at the live-burner limit (409 mail.burner_limit) is told so in words, with the time the
    // first of their live ones runs out when the list has it, instead of the server's own error text. `burners` is a
    // list read after the 409 (or null when that read failed: then no count or time is named, rather than an old one).
    // The server calls an unexpired burner that still takes mail `live` (burners.stateOf), and that is what it counts.
    // `limit` is the number the 409 was counted against (its `limit`, absent from an older server): a list read after it
    // with fewer live ones means one expired or took its one message in between, so there is room now; with more (the
    // limit was lowered) the time named is the one after which fewer than `limit` are left, not the first expiry.
    function limitText(burners, limit) {
        var live = (burners || []).filter(function (x) { return x.state === 'live' && x.burner && x.burner.expires_at; })
            .map(function (x) { return x.burner.expires_at; })
            .sort(function (a, b) { return Date.parse(a) - Date.parse(b); });
        var max = typeof limit === 'number' && limit > 0 ? limit : 0;
        if (burners && max && live.length < max) {
            return 'One of your addresses has just stopped taking mail, so there is room for another now. Try again.';
        }
        if (!live.length) {
            return 'You already have as many live addresses as you can have at once. You can make another when one of them expires.';
        }
        var over = max && live.length > max;
        var next = over ? live[live.length - max] : live[0];
        return 'You already have ' + live.length + ' live addresses, '
            + (over ? 'more than the ' + max + ' you can have at once now.' : 'the most you can have at once.')
            + ' You can make another after ' + when(next) + (over ? '.' : ', when the first one expires.');
    }

    function save(b) { try { localStorage.setItem(KEY, JSON.stringify(b)); } catch (e) { /* private mode: this tab only */ } }
    function load() { try { var b = JSON.parse(localStorage.getItem(KEY) || 'null'); return b && Date.parse(b.expires_at) > Date.now() ? b : null; } catch (e) { return null; } }
    function forget() { try { localStorage.removeItem(KEY); } catch (e) { /* */ } }
    function say(text) { problem.textContent = text || ''; problem.hidden = !text; }
    function copyText(btn, text) {
        if (!navigator.clipboard) return;
        navigator.clipboard.writeText(text).then(function () {
            var was = btn.textContent; btn.textContent = 'Copied';
            setTimeout(function () { btn.textContent = was; }, 1400);
        }, function () {});
    }
    function stop() { clearInterval(poll); clearInterval(tick); poll = tick = null; }

    function show(b) {
        current = b;
        start.hidden = true;
        box.hidden = false;
        addr.textContent = b.address;
        codeBox.hidden = true;
        wait.hidden = false;
        stop();
        var paint = function () {
            var ms = Date.parse(b.expires_at) - Date.now();
            if (ms <= 0) { expire(false); return; }
            var m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
            left.textContent = m + ':' + (s < 10 ? '0' : '') + s + ' left';
        };
        paint();
        tick = setInterval(paint, 1000);
        var ask = function () {
            if (document.hidden || current !== b) return;
            var headers = { Accept: 'application/json' };
            if (b.token) headers['x-mail-burner-token'] = b.token;
            fetch('/api/v1/burners/' + encodeURIComponent(b.id) + '/code', { headers: headers, credentials: 'same-origin' })
                .then(function (r) {
                    // The server's clock (its Date header, to the second), for the one answer that needs it below.
                    var date = r.headers && typeof r.headers.get === 'function' ? Date.parse(r.headers.get('Date') || '') : NaN;
                    return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, j: j, date: date }; });
                })
                .then(function (res) {
                    // An answer about an address this page no longer shows (it expired here, or another took its
                    // place while the request was out) changes nothing: a late 410 or code for A must not touch B.
                    if (current !== b) return;
                    if (res.ok && res.j && res.j.code) {
                        codeText.textContent = res.j.code;
                        codeFrom.textContent = (res.j.from ? 'From ' + res.j.from : 'Arrived') + (res.j.received_at ? ' at ' + new Date(res.j.received_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
                        codeBox.hidden = false;
                        wait.hidden = true;
                    } else if (res.status === 410) {
                        // The server says its time is up (this device's clock may run slow). Its mail is called
                        // deleted only when the server says the purge has finished with it.
                        expire(res.j && res.j.purged === true);
                    } else if (res.status === 404 && res.j && res.j.code !== 'mail.no_code') {
                        // A signed-in person's address opens with the session alone, so a 404 while it still has time
                        // means whoever is signed in here now (nobody, or another account) may not read it: the
                        // server never says whose it is. That is not an expiry, and nothing is said to be deleted.
                        // "Still has time" is the server's clock when it sent one: once the address has expired there
                        // the purge removes it and its own owner gets this 404, so a slow device clock must not turn
                        // that expiry into "another account's" (the header is whole seconds, hence the second added).
                        // With no usable server date, neither reason is established. Do not guess from the device clock.
                        if (!b.token && isNaN(res.date)) {
                            close('That address is no longer available here. It may have expired. If it is still active, its owner can find it under "Your addresses" once signed in.');
                        } else if (!b.token && Date.parse(b.expires_at) > res.date + 1000) notHere();
                        else expire(false);
                    }
                })
                .catch(function () {});
        };
        ask();
        poll = setInterval(ask, 4000);
    }
    // `purged` is true only when the server has said the address's mail is deleted. This device's clock, a 404 or a
    // 410 with the purge still to run cannot say that: the mail is out of reach, and its deletion is still to come.
    function close(text) {
        stop();
        forget();
        current = null;
        box.hidden = true;
        start.hidden = false;
        start.querySelector('button').textContent = 'Get another 10-minute address';
        say(text);
    }
    function expire(purged) {
        close(purged === true
            ? 'That address has expired, and its mail is deleted.'
            : 'That address has expired. Its mail can no longer be read, and it will be deleted.');
    }
    // The address this browser kept belongs to an account that is not the one signed in here now. It is forgotten on
    // this device, and nothing on this page reads its code again; its owner still finds it, with its expiry, under
    // "Your addresses" once signed in, so that is all the page promises.
    function notHere() {
        close('That address belongs to an account that is not signed in here. Its owner finds it under "Your addresses" once signed in, until it expires.');
    }

    start.querySelector('button').addEventListener('click', function () {
        var btn = this;
        var turn = ++attempt;
        btn.disabled = true;
        say('');
        fetch('/api/v1/burners', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' })
            .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
            .then(function (res) {
                btn.disabled = false;
                // A signed-in person's address belongs to their account and has no token of its own: the session opens it. Asking for one here told
                // every signed-in person "No address was made" while it was (2026-12-07).
                if (!res.ok || !res.j.burner) {
                    if (res.status === 409 && res.j && res.j.code === 'mail.burner_limit') {
                        // Read the list again now: the one drawn when the page opened may not have arrived, may have
                        // failed, or may be out of date. Only the newest click's answer is said.
                        var limit = res.j.limit;
                        refreshMine().then(function (fresh) { if (turn === attempt) say(limitText(fresh ? myBurners : null, limit)); });
                        return;
                    }
                    say(res.status === 429 ? 'You have made a lot of addresses from here this hour. Try again later, or sign in.'
                        : res.status === 503 ? 'Every free address is in use right now. Try again in a few minutes.'
                            : (res.j && res.j.detail) || 'No address was made. Try again.');
                    return;
                }
                var b = { id: res.j.burner.id, address: res.j.burner.address, expires_at: res.j.burner.expires_at, token: res.j.token || null };
                save(b);
                show(b);
                // A signed-in person's new address joins their list now, not on the next visit.
                if (!b.token) refreshMine();
            })
            .catch(function () { btn.disabled = false; say('The network did not answer. Try again.'); });
    });
    copy.addEventListener('click', function () { if (current) copyText(copy, current.address); });
    codeCopy.addEventListener('click', function () { copyText(codeCopy, codeText.textContent); });
    var kept = load();
    if (kept) show(kept);

    // A signed-in person's own addresses (GET /api/v1/me/mail): the kind, the address, its state and the count of
    // messages. Nothing here reads a message. It is asked for only when someone is signed in (the navbar says so, or the
    // page has the session cookie), so a visitor's console shows no 401 on every visit; the section stays hidden.
    var mine = document.querySelector('[data-mail-mine]');
    if (!mine) return;
    var list = mine.querySelector('[data-mail-mine-list]');
    var empty = mine.querySelector('[data-mail-mine-empty]');
    var KIND = { masks: 'Mask', burners: 'Ten-minute address', agent_inboxes: 'Agent inbox' };
    // A mask is `active`, a burner `live` (burners.stateOf), an agent inbox `active`: both are on.
    var STATE = { active: 'Active', live: 'Live', disabled: 'Off', expired: 'Expired', consumed: 'Used' };
    var ON = { active: true, live: true };
    var asked = false;
    // Reads can overlap (the first one and one after a new address or a 409); each is numbered, and an answer older
    // than the one already drawn is dropped, so the list never goes back to an earlier state.
    var sent = 0, drawn = 0;
    function ask(again) {
        if (asked && !again) return Promise.resolve(false);
        asked = true;
        var seq = ++sent;
        return fetch('/api/v1/me/mail', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (j) {
                if (!j) return drawn >= seq;
                if (seq < drawn) return true;
                drawn = seq;
                mine.hidden = false;
                myBurners = j.burners || [];
                list.textContent = '';
                var rows = [];
                ['agent_inboxes', 'burners', 'masks'].forEach(function (k) { (j[k] || []).forEach(function (x) { rows.push({ kind: k, x: x }); }); });
                empty.hidden = rows.length > 0;
                rows.forEach(function (r) {
                    var li = document.createElement('li'); li.className = 'ml-row';
                    var a = document.createElement('span'); a.className = 'ml-row-addr'; a.textContent = r.x.address || '';
                    var st = document.createElement('span'); st.className = 'ml-row-state' + (ON[r.x.state] ? ' is-on' : ''); st.textContent = STATE[r.x.state] || r.x.state || '';
                    var meta = document.createElement('span'); meta.className = 'ml-row-meta';
                    var n = r.x.counts && typeof r.x.counts.messages === 'number' ? r.x.counts.messages : 0;
                    // A burner says when it runs out (or ran out): the time on this device's clock.
                    var end = r.kind === 'burners' && r.x.burner && r.x.burner.expires_at ? when(r.x.burner.expires_at) : '';
                    var ends = !end ? '' : r.x.state === 'live' ? ' · expires ' + end : r.x.state === 'expired' ? ' · expired ' + end : '';
                    meta.textContent = KIND[r.kind] + (r.x.purpose ? ' · ' + r.x.purpose : '') + ' · ' + n + (n === 1 ? ' message' : ' messages') + ends;
                    li.appendChild(a); li.appendChild(st); li.appendChild(meta);
                    list.appendChild(li);
                });
                return true;
            })
            .catch(function () { return drawn >= seq; });
    }
    refreshMine = function () { return ask(true); };
    // mail.js runs before navbar.js (both deferred, in that order), so the navbar's answer always arrives after this.
    document.addEventListener('openvibe-navbar-auth', function (e) { if (e.detail && e.detail.user) ask(); });
    if (/(?:^|;\s*)ov_token=[^;]/.test(document.cookie || '')) ask();
})();
