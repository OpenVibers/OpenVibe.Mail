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

/**
 * Claim one keyed reply before anything is dispatched for it: the row goes in as transport 'pending' and only
 * the request that won the insert (or an atomic takeover) may dispatch. Overlapping retries with the same key
 * wait for the claim's outcome and replay it, instead of each sending a second letter; a recorded failure is
 * taken over and re-attempted; a claim left pending by a request that died mid-dispatch goes stale and the next
 * retry takes it over. Returns { kind: 'owner' }, { kind: 'done', result } (replay the recorded success), or
 * { kind: 'pending' } (another request is still dispatching this key).
 */
async function claimKeyed({ db, inbox, owner, recipient, subject, bareId }) {
    const deadline = Date.now() + CLAIM_WAIT_MS;
    for (;;) {
        const prior = await db.maybe(sql`SELECT sent, rfc_message_id, transport, created_at FROM mail_sent_mail WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId}`);
        if (!prior) {
            const claimed = await db.tx(async (t) => t.maybe(sql`
                INSERT INTO mail_sent_mail (inbox_id, owner_subject, rfc_message_id, to_address, subject, sent, reason, transport)
                VALUES (${inbox.id}, ${owner}, ${bareId}, ${recipient}, ${reply.headerValue(subject) || null}, false, null, 'pending')
                ON CONFLICT (inbox_id, rfc_message_id) DO NOTHING RETURNING inbox_id`));
            if (claimed) return { kind: 'owner' };
            continue;   // lost the insert race; read the winner's row next round
        }
        if (prior.sent) return { kind: 'done', result: { sent: true, message_id: null, rfc_message_id: prior.rfc_message_id, reason: null } };
        const stale = prior.transport === 'pending' && Date.now() - new Date(prior.created_at).getTime() > CLAIM_STALE_MS;
        if (prior.transport !== 'pending' || stale) {
            const took = await db.tx(async (t) => t.maybe(sql`
                UPDATE mail_sent_mail SET transport = 'pending', reason = null, created_at = now()
                WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${bareId} AND NOT sent
                  AND (transport <> 'pending' OR created_at < now() - (${CLAIM_STALE_MS} * interval '1 millisecond'))
                RETURNING inbox_id`));
            if (took) return { kind: 'owner' };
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
 * { sent, message_id, rfc_message_id, reason }. `sent` is what the mail server answered — never "delivered".
 *
 *   { db, config, inbox, owner, to, body, subject, inReplyTo, references, messageId, agentName, now, lookups }
 * `lookups` ({ txt, mx }) is only ever passed by tests, like `smtp`: it stands in for DNS when the managed
 * relay's domain check runs. Production callers omit it and the real resolvers answer.
 */
async function sendReply({ db, config, inbox, owner, to, body, subject = null, inReplyTo = null, references = [], messageId = null, idempotencyKey = null, agentName = null, now = () => Date.now(), smtp = null, lookups = null }) {
    const mailer = smtp || require('../stalwart/smtp');
    const recipient = String(to || '').trim().toLowerCase();
    const from = inbox.address;
    if (!recipient) return { sent: false, message_id: null, rfc_message_id: null, reason: 'A reply needs someone to go to.' };
    if (recipient === from.toLowerCase()) return { sent: false, message_id: null, rfc_message_id: null, reason: 'An agent does not answer itself.' };

    const domain = String(from).slice(from.lastIndexOf('@') + 1);
    // Idempotent retry (the caller's stable key, e.g. a fabric work key): the RFC Message-ID is derived from
    // the key, and the key is claimed BEFORE dispatch (claimKeyed), so overlapping retries send once on every
    // route and a retry after a crash-after-send replays the recorded success. A recorded failure is NOT
    // replayed: the next retry takes the claim over and re-attempts.
    const keyed = Boolean(idempotencyKey && !messageId);
    let rfcMessageId = messageId || reply.newMessageId(domain);
    if (keyed) {
        rfcMessageId = `${crypto.createHash('sha256').update(`${inbox.id}\0${idempotencyKey}`).digest('hex')}@${domain}`;
        const claim = await claimKeyed({ db, inbox, owner, recipient, subject, bareId: reply.bare(rfcMessageId) });
        if (claim.kind === 'done') return claim.result;
        if (claim.kind === 'pending') return { sent: false, message_id: null, rfc_message_id: null, reason: 'A reply with this key is already being sent; retry shortly.' };
    }
    const built = reply.buildReply({ from, to: recipient, subject, body, messageId: rfcMessageId, inReplyTo, references, at: now(), agentName });

    let route = routeFor(recipient, config);
    const managed = !isLocal(recipient, config) && config.outbound && config.outbound.enabled ? await providers.list(db) : [];
    if (managed.length) route = { kind: 'relay', providerManaged: true };
    let outcome;
    if (!route) {
        outcome = { ok: false, code: 0, reason: OUTBOUND_CLOSED };
    } else if (route.providerManaged) {
        outcome = await providers.sendWithFailover({ db, config, from, to: recipient, message: built, kind: 'person', smtp: mailer, now: new Date(now()), lookupTxt: lookups && lookups.txt, lookupMx: lookups && lookups.mx });
        route = outcome.route || null;
    } else {
        outcome = await mailer.sendMessage(route, { from, to: recipient, message: built });
    }

    // Recorded whatever happened, in one transaction: the row and the answer cannot disagree. A keyed send
    // finalizes its claim (guarded by NOT sent, so a recorded success is terminal: a late refusal from any
    // racing attempt can never overwrite it and make the next retry send again); unkeyed sends keep DO
    // NOTHING as before.
    await db.tx(async (t) => {
        await t.exec(keyed ? sql`
            UPDATE mail_sent_mail SET sent = ${Boolean(outcome.ok)}, reason = ${outcome.reason ? String(outcome.reason).slice(0, 300) : null}, transport = ${route ? route.kind : 'none'}
            WHERE inbox_id = ${inbox.id} AND rfc_message_id = ${reply.bare(rfcMessageId)} AND NOT sent`
            : sql`
            INSERT INTO mail_sent_mail (inbox_id, owner_subject, rfc_message_id, to_address, subject, sent, reason, transport)
            VALUES (${inbox.id}, ${owner}, ${reply.bare(rfcMessageId)}, ${recipient}, ${reply.headerValue(subject) || null},
                    ${Boolean(outcome.ok)}, ${outcome.reason ? String(outcome.reason).slice(0, 300) : null}, ${route ? route.kind : 'none'})
            ON CONFLICT (inbox_id, rfc_message_id) DO NOTHING`);
    });

    return {
        sent: Boolean(outcome.ok),
        message_id: null,
        rfc_message_id: outcome.ok ? reply.bare(rfcMessageId) : null,
        reason: outcome.ok ? null : String(outcome.reason || 'The mail server refused the reply.').slice(0, 300),
    };
}

module.exports = { sendReply, routeFor, canSendTo, isLocal, OUTBOUND_CLOSED };
