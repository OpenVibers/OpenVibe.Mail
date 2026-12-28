'use strict';

/**
 * Sending an agent's reply: build it (server/domain/agent-reply.js), then hand it to the mail server.
 *
 * There are two paths, and the second one is CLOSED until the owner says otherwise.
 *
 *   * LOCAL — always available. The recipient is on one of our own domains (openvibe.email, a mask domain, a burner
 *     domain). The mail server already takes mail for these over loopback, so Mail submits it there on port 25 with
 *     no relay and no credentials, and no packet leaves the host.
 *   * OUTBOUND — OFF by default. Sending to anyone else is not ours yet: the plan puts it in M2, and it waits on the
 *     owner (a separate mail IPv4, its PTR record, and Workers Paid for the relay). MAIL_OUTBOUND=on is what turns
 *     it on; only then is the outbound relay (MAIL_RELAY_HOST) even considered. With the switch off, routeFor
 *     answers null before any connection is made, so a reply to a stranger never opens a socket outward — the caller
 *     turns it into the person's approval instead.
 *
 * Every send is written to mail_sent_mail in the same commit as its outcome, so an agent's page can show what it
 * answered and a person can see what left their address in their name.
 */
const crypto = require('crypto');
const { sql } = require('openvibe-sdk/db');
const reply = require('./agent-reply');
const providers = require('./outbound-providers');

/** The words a person reads when a reply cannot go outside OpenVibe yet. */
const OUTBOUND_CLOSED = 'OpenVibe Mail cannot send outside OpenVibe yet: the reply waits here.';

/**
 * Where a reply for this recipient goes: 'local' (the mail server on loopback) or 'relay' (the outbound relay, only
 * with MAIL_OUTBOUND on), and the SMTP settings for it. `null` when a reply may not be sent there at all — which is
 * every address outside our own domains until outbound is switched on.
 */
function routeFor(recipient, config) {
    if (reply.isLocalAddress(recipient, config.addresses)) {
        const local = config.localSubmission;
        return { kind: 'local', host: local.host, port: local.port, starttls: false, user: null, password: null, timeoutMs: reply.LOCAL_TIMEOUT_MS };
    }
    // Outbound mail is not ours to send yet (plan M2, waiting on the owner). A switch, off by default, is the only
    // way on; with it off nothing here reads the relay's settings and no connection is ever opened.
    const outbound = config.outbound;
    if (!outbound || !outbound.enabled) return null;
    const relay = config.relay;
    if ((!relay || !relay.host) && config.outbound.providerRouting !== false) return { kind: 'relay', providerManaged: true, timeoutMs: reply.TIMEOUT_MS };
    if (!relay || !relay.host) return null;
    return {
        kind: 'relay', host: relay.host, port: relay.port, secure: relay.secure,
        starttls: relay.starttls, user: relay.user, password: relay.password, timeoutMs: reply.TIMEOUT_MS,
    };
}

const CLAIM_POLL_MS = 200;
const CLAIM_WAIT_MS = 60_000;
const CLAIM_STALE_MS = 5 * 60_000;

/** What an idempotency key may be: the bounded ASCII work key OpenVibe.Actor sends. Anything else is refused. */
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:._-]{1,200}$/;
const isIdempotencyKey = (key) => typeof key === 'string' && IDEMPOTENCY_KEY_RE.test(key);
const BAD_KEY = 'An idempotency key is 1 to 200 letters, digits or : . _ - characters.';
const IN_FLIGHT = 'A reply with this key is already being sent; retry shortly.';
const UNCERTAIN = 'An earlier attempt with this key was not confirmed by the mail server and may have gone out, so it is not sent again.';

const UNCONFIRMED = 'The mail server did not confirm the reply, so it may have gone out';

/**
 * What a reply that was not confirmed as sent IS, as a stable `code` beside mail.agent-reply-result@1, so a caller
 * never has to read English and never mistakes "may have gone out" for "did not go out":
 *
 *   * refused     — nothing went out: the mail server or Mail itself refused it for certain. Safe to try again.
 *   * unconfirmed — the transport took it and never confirmed (a lost acknowledgment, or an earlier attempt with this
 *                   key that did that): it may have gone out, so it must not be presented as refused nor resent.
 *   * in_progress — another request with this key is still sending it; its outcome is not known yet.
 *   * outbound_closed / bad_idempotency_key — nothing was sent, for those reasons.
 */
const REPLY_CODES = Object.freeze({
    refused: 'mail.reply.refused',
    unconfirmed: 'mail.reply.unconfirmed',
    inProgress: 'mail.reply.in_progress',
    outboundClosed: 'mail.outbound_closed',
    badKey: 'mail.reply.bad_idempotency_key',
});

const notSent = (reason, code) => ({ sent: false, message_id: null, rfc_message_id: null, reason: String(reason).slice(0, 300), code });

/**
 * Did the transport definitely NOT take the reply? Only then may a keyed reply be attempted again. A mail server's
 * refusal code (4xx/5xx) is definite; so is an outcome the transport marks as not uncertain, or an SMTP session that
 * failed before the message text was written. Anything else (a lost acknowledgment, a missing answer) may have
 * gone out.
 */
function confirmedRefusal(outcome) {
    if (outcome.uncertain === true) return false;
    const code = Number(outcome.code) || 0;
    if (code >= 400 && code < 600) return true;
    return outcome.uncertain === false || outcome.written === false;
}

/**
 * Claim one keyed reply before anything is dispatched for it. The row goes in as transport 'pending' with this
 * request's `attempt`; only the request that won the insert (or an atomic takeover) may dispatch, and it marks the
 * row 'dispatching' (still under its attempt) just before it hands the reply to a transport.
 *
 *   * sent — replay the recorded success, send nothing.
 *   * uncertain, or 'dispatching' gone stale (the request died mid-dispatch) — it may have gone out: never resent.
 *   * a confirmed refusal, or a 'pending' claim gone stale before it dispatched — taken over and attempted again.
 *   * a live 'pending'/'dispatching' claim — wait for its outcome (up to CLAIM_WAIT_MS), then replay or take over.
 *
 * Returns { kind: 'owner', attempt }, { kind: 'done', result }, { kind: 'uncertain' } or { kind: 'pending' }.
 */
async function claimKeyed({ db, inbox, owner, recipient, subject, bareId }) {
    const deadline = Date.now() + CLAIM_WAIT_MS;
    const attempt = crypto.randomUUID();
    const staleBefore = sql`now() - (${CLAIM_STALE_MS}::integer * interval '1 millisecond')`;
    for (;;) {
        const prior = await db.maybe(sql`
            SELECT sent, uncertain, rfc_message_id, transport, created_at < ${staleBefore} AS stale
              FROM mail_sent_mail WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId}`);
        if (!prior) {
            const claimed = await db.tx(async (t) => t.maybe(sql`
                INSERT INTO mail_sent_mail (inbox_id, owner_subject, rfc_message_id, to_address, subject, sent, reason, transport, attempt)
                VALUES (${inbox.id}, ${owner}, ${bareId}, ${recipient}, ${reply.headerValue(subject) || null}, false, null, 'pending', ${attempt})
                ON CONFLICT (inbox_id, rfc_message_id) DO NOTHING RETURNING inbox_id`));
            if (claimed) return { kind: 'owner', attempt };
            continue;   // lost the insert race; read the winner's row next round
        }
        if (prior.sent) return { kind: 'done', result: { sent: true, message_id: null, rfc_message_id: prior.rfc_message_id, reason: null } };
        if (prior.uncertain) return { kind: 'uncertain' };
        if (prior.transport === 'dispatching') {
            if (prior.stale) return { kind: 'uncertain' };
        } else if (prior.transport !== 'pending' || prior.stale) {
            const took = await db.tx(async (t) => t.maybe(sql`
                UPDATE mail_sent_mail SET transport = 'pending', reason = null, attempt = ${attempt}, created_at = now()
                WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId} AND NOT sent AND NOT uncertain
                  AND (transport NOT IN ('pending', 'dispatching') OR (transport = 'pending' AND created_at < ${staleBefore}))
                RETURNING inbox_id`));
            if (took) return { kind: 'owner', attempt };
            // another retry took the claim first; fall through and wait on its outcome
        }
        if (Date.now() >= deadline) return { kind: 'pending' };
        await new Promise((r) => setTimeout(r, CLAIM_POLL_MS));
    }
}

/** Can a reply go to this address at all (locally, or outside once the owner turns outbound on)? */
const canSendTo = (recipient, config) => Boolean(routeFor(recipient, config));

/** Is this address on one of our own domains? Then a reply to it never leaves the host. */
const isLocal = (recipient, config) => reply.isLocalAddress(recipient, config.addresses);

/**
 * Send one reply FROM an agent's inbox and record it. Answers mail.agent-reply-result@1:
 * { sent, message_id, rfc_message_id, reason }. `sent` is what the mail server answered — never "delivered". A
 * reply that was not confirmed as sent also carries `code` (REPLY_CODES): refused (nothing went out) is never
 * confused with unconfirmed (it may have gone out) or in_progress (another request is still sending it).
 *
 *   { db, config, inbox, owner, to, body, subject, inReplyTo, references, messageId, idempotencyKey, agentName, now, lookups }
 * `idempotencyKey` (optional, isIdempotencyKey) makes retries of one logical reply send at most once.
 * `lookups` ({ txt, mx }) is only ever passed by tests, like `smtp`: it stands in for DNS when the managed
 * relay's domain check runs. Production callers omit it and the real resolvers answer.
 */
async function sendReply({ db, config, inbox, owner, to, body, subject = null, inReplyTo = null, references = [], messageId = null, idempotencyKey = null, agentName = null, now = () => Date.now(), smtp = null, lookups = null }) {
    const mailer = smtp || require('../stalwart/smtp');
    const recipient = String(to || '').trim().toLowerCase();
    const from = inbox.address;
    if (!recipient) return notSent('A reply needs someone to go to.', REPLY_CODES.refused);
    if (recipient === from.toLowerCase()) return notSent('An agent does not answer itself.', REPLY_CODES.refused);

    const domain = String(from).slice(from.lastIndexOf('@') + 1);
    // Idempotent retry (the caller's stable key, e.g. a fabric work key). An explicit key must be well formed: a
    // malformed or empty one is refused before anything is dispatched, never quietly treated as "no key"; only a
    // caller that omits the key keeps the unkeyed behaviour. The RFC Message-ID is derived from the key and the key
    // is claimed BEFORE dispatch (claimKeyed), so overlapping retries send once on every route, a retry after a
    // crash-after-send replays the recorded success, and only a confirmed refusal is ever attempted again.
    if (idempotencyKey !== null && idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey)) return notSent(BAD_KEY, REPLY_CODES.badKey);
    const keyed = Boolean(idempotencyKey && !messageId);
    let rfcMessageId = messageId || reply.newMessageId(domain);
    let attempt = null;
    if (keyed) {
        rfcMessageId = `${crypto.createHash('sha256').update(`${inbox.id}\0${idempotencyKey}`).digest('hex')}@${domain}`;
        const claim = await claimKeyed({ db, inbox, owner, recipient, subject, bareId: reply.bare(rfcMessageId) });
        if (claim.kind === 'done') return claim.result;
        if (claim.kind === 'uncertain') return notSent(UNCERTAIN, REPLY_CODES.unconfirmed);
        if (claim.kind === 'pending') return notSent(IN_FLIGHT, REPLY_CODES.inProgress);
        attempt = claim.attempt;
    }
    const bareId = reply.bare(rfcMessageId);
    const built = reply.buildReply({ from, to: recipient, subject, body, messageId: rfcMessageId, inReplyTo, references, at: now(), agentName });

    let route = routeFor(recipient, config);
    const managed = !isLocal(recipient, config) && config.outbound && config.outbound.enabled ? await providers.list(db) : [];
    if (managed.length) route = { kind: 'relay', providerManaged: true };
    let outcome;
    if (!route) {
        outcome = { ok: false, code: 0, reason: OUTBOUND_CLOSED, uncertain: false };
    } else {
        if (keyed) {
            // Still this request's claim? Mark it dispatching under the same attempt; from here on nobody takes it
            // over. If the claim went stale and another retry took it, this request sends nothing.
            const mine = await db.tx(async (t) => t.maybe(sql`
                UPDATE mail_sent_mail SET transport = 'dispatching', created_at = now()
                WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId} AND attempt = ${attempt} AND transport = 'pending' AND NOT sent
                RETURNING inbox_id`));
            if (!mine) return notSent(IN_FLIGHT, REPLY_CODES.inProgress);
        }
        try {
            if (route.providerManaged) {
                // The managed relay verifies the sending domain in DNS. Only a test passes `lookups`; without it the
                // resolvers stay undefined so the adapters' real DNS lookups run (a null would replace them).
                outcome = await providers.sendWithFailover({ db, config, from, to: recipient, message: built, kind: 'person', smtp: mailer, now: new Date(now()),
                    lookupTxt: (lookups && lookups.txt) || undefined, lookupMx: (lookups && lookups.mx) || undefined });
                route = outcome.route || null;
            } else {
                outcome = await mailer.sendMessage(route, { from, to: recipient, message: built });
            }
        } catch (err) {
            // A transport that threw may already have handed the reply over: a keyed claim settles as uncertain.
            if (keyed) {
                await db.tx(async (t) => t.exec(sql`
                    UPDATE mail_sent_mail SET uncertain = true, transport = ${route.kind || 'none'}, reason = ${'The mail server did not confirm the reply.'}
                    WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId} AND attempt = ${attempt} AND NOT sent`));
            }
            throw err;
        }
    }

    // Recorded whatever happened, in one transaction: the row and the answer cannot disagree. A keyed send settles
    // its own claim: a success is recorded whatever attempt it came from and is terminal (nothing below may clear
    // it); a refusal or an unconfirmed outcome settles only under this request's attempt, so a late answer from
    // an attempt that lost its claim cannot release a successor's claim. A confirmed refusal leaves the key open for
    // the next retry; an unconfirmed outcome is marked uncertain and is never sent again. Unkeyed sends keep DO
    // NOTHING as before.
    const reason = outcome.reason ? String(outcome.reason).slice(0, 300) : null;
    const transport = route ? route.kind : 'none';
    // Refused for certain, or taken and never confirmed? The same test settles the keyed claim and labels the answer,
    // so what the caller is told and what a retry will do never disagree (keyed or not).
    const refused = !outcome.ok && confirmedRefusal(outcome);
    await db.tx(async (t) => {
        if (!keyed) {
            await t.exec(sql`
                INSERT INTO mail_sent_mail (inbox_id, owner_subject, rfc_message_id, to_address, subject, sent, reason, transport)
                VALUES (${inbox.id}, ${owner}, ${bareId}, ${recipient}, ${reply.headerValue(subject) || null},
                        ${Boolean(outcome.ok)}, ${reason}, ${transport})
                ON CONFLICT (inbox_id, rfc_message_id) DO NOTHING`);
        } else if (outcome.ok) {
            await t.exec(sql`
                UPDATE mail_sent_mail SET sent = true, uncertain = false, reason = null, transport = ${transport}
                WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId}`);
        } else {
            await t.exec(sql`
                UPDATE mail_sent_mail SET reason = ${reason}, transport = ${transport}, uncertain = ${!refused}
                WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId} AND attempt = ${attempt} AND NOT sent`);
        }
    });

    if (outcome.ok) return { sent: true, message_id: null, rfc_message_id: bareId, reason: null };
    if (outcome.reason === OUTBOUND_CLOSED) return notSent(OUTBOUND_CLOSED, REPLY_CODES.outboundClosed);
    if (refused) return notSent(outcome.reason || 'The mail server refused the reply.', REPLY_CODES.refused);
    return notSent(`${UNCONFIRMED}${outcome.reason ? `: ${outcome.reason}` : '.'}`, REPLY_CODES.unconfirmed);
}

module.exports = { sendReply, routeFor, canSendTo, isLocal, isIdempotencyKey, OUTBOUND_CLOSED, REPLY_CODES };
