'use strict';

/**
 * Burners: an address that is thrown away.
 *
 * A burner exists to receive one thing — a verification code, a newsletter, a receipt — and to be gone afterwards.
 * It has an expiry, and when it expires its mail is deleted: not archived, not hidden, deleted.
 *
 * A burner may be made without an account. That is the ten-minute burner, and it is the reason for the limits in
 * front of it: ten an hour from one address, a global cap on live anonymous burners, and five alive at once for a
 * person who has an account.
 *
 * Every burner is its own Stalwart directory account, anonymous or owned. The mail server isolates it; the service
 * reads that account's mailbox with no recipient matching at all, so no sender-written header can move a message
 * from one burner to another.
 */
const crypto = require('crypto');
const { sql } = require('openvibe-sdk/db');
const { ids } = require('openvibe-contracts');
const { burnerAddress } = require('./addresses');
const { ensureOwnerMailbox } = require('./mailboxes');
const { liveBurnerExpiries, countLiveAnonBurners, lockAnonBurners, bump } = require('./limits');
const { summary, observe } = require('./messages');
const { extractCode } = require('../stalwart/code');

const EXPIRIES = {
    '10m': 10 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
};
const ANON_EXPIRY = '10m';
const TOKEN_PREFIX = 'mbt_';

function shape(row) {
    if (!row) return null;
    return {
        id: row.id,
        address: row.address,
        owner: row.owner_subject || row.owner || null,
        expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at,
        first_message_only: Boolean(row.first_message_only),
        created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    };
}

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function newToken() {
    return `${TOKEN_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
}

/** The burner's expiry in milliseconds, or null when the name is not one we know. */
function expiryMs(name) {
    return EXPIRIES[String(name || '').trim().toLowerCase()] || null;
}

/**
 * What a 409 mail.burner_limit says beside its code, so an app or agent can tell the person without reading the list:
 * the `limit`, how many are `live`, when the first live one expires (`first_expires_at`), and `room_at`, the time
 * after which another can be made by expiry alone (the first expiry, or a later one when the limit was lowered below
 * what the person has). A first-message-only burner that takes its message frees room sooner. With no live burner
 * (a limit of 0) both times are null.
 */
function limitFacts(expiries, limit) {
    const over = expiries.length - Math.max(limit, 0);
    return {
        limit,
        live: expiries.length,
        first_expires_at: expiries[0] || null,
        room_at: over >= 0 ? (expiries[over] || null) : null,
    };
}

/**
 * Make a burner.
 *
 * `owner` is the person, or null for a burner made without an account. `ip` is the address the request came from;
 * it is what the anonymous limit counts. The token comes back once, in the answer, and only the hash of it is kept.
 */
async function createBurner({
    db, config, owner = null, expires = ANON_EXPIRY, firstMessageOnly = false, ip = null, now = () => Date.now(),
}) {
    const key = String(expires || '').trim().toLowerCase();
    const ttl = expiryMs(key);
    if (!ttl) {
        const err = new Error(`expires must be one of ${Object.keys(EXPIRIES).join(', ')}`);
        err.code = 'mail.bad_expiry';
        err.status = 400;
        throw err;
    }
    if (!owner && key !== ANON_EXPIRY) {
        const err = new Error('a burner without an account lives for ten minutes');
        err.code = 'mail.anon_expiry';
        err.status = 400;
        throw err;
    }
    const live = owner ? ttl : Math.min(ttl, config.limits.anonBurnerTtlMinutes * 60 * 1000);

    return db.tx(async (t) => {
        if (owner) {
            await ensureOwnerMailbox(t, { ownerSubject: owner, baseDomain: config.addresses.base });
            const expiries = await liveBurnerExpiries(t, owner);
            const limit = config.limits.maxLiveBurners;
            if (expiries.length >= limit) {
                const err = new Error(`a person may have ${limit} burners alive at once`);
                err.code = 'mail.burner_limit';
                err.status = 409;
                // The limit this count was held against, so the page can tell "at the limit" from "one has just
                // freed up" when it reads the list again after this answer.
                err.limit = limit;
                err.extra = limitFacts(expiries, limit);
                throw err;
            }
        } else {
            // A global ceiling first, so one person or a botnet cannot fill the database with live anonymous rows;
            // then the per-IP creation limit.
            await lockAnonBurners(t);
            const liveAnon = await countLiveAnonBurners(t);
            if (liveAnon >= config.limits.maxLiveAnonBurners) {
                const err = new Error('the anonymous burner capacity is full; try again later');
                err.code = 'mail.burner_capacity';
                err.status = 503;
                throw err;
            }
            const { count } = await bump(t, { key: `burner:ip:${ip || 'unknown'}`, windowMs: 60 * 60 * 1000 });
            if (count > config.limits.burnersPerIpHour) {
                const err = new Error('too many burners from this address; try again later');
                err.code = 'mail.burner_rate';
                err.status = 429;
                throw err;
            }
        }

        const token = owner ? null : newToken();
        const guestId = owner ? null : `gst_${ids.ulid(now())}`;
        const domain = config.addresses.burners[Math.floor(Math.random() * config.addresses.burners.length)];
        for (let attempt = 0; attempt < 6; attempt++) {
            const address = burnerAddress(domain);
            const row = await t.maybe(sql`
                INSERT INTO mail_burners
                    (id, owner_subject, address, token_hash, guest_id, expires_at, first_message_only)
                VALUES
                    (${`bnr_${ids.ulid(now())}`}, ${owner}, ${address},
                     ${token ? hashToken(token) : null}, ${guestId},
                     ${new Date(now() + live).toISOString()}, ${Boolean(firstMessageOnly)})
                ON CONFLICT (address) DO NOTHING
                RETURNING id, owner_subject, address, expires_at, first_message_only, created_at`);
            if (!row) continue;
            return { burner: shape(row), token };
        }
        const err = new Error('the address is taken; try again');
        err.code = 'mail.address_taken';
        err.status = 503;
        throw err;
    });
}

/** The person's burners, newest first. */
async function listBurners({ db, owner }) {
    const rows = await listBurnerRows({ db, owner });
    return rows.map(shape);
}

/** The person's burners with the fields /me/mail needs beyond the contract (first message and expiry). */
async function listBurnerRows({ db, owner }) {
    const rows = await db.many(sql`
        SELECT id, owner_subject, address, expires_at, first_message_only, first_message_at, created_at
          FROM mail_burners WHERE owner_subject = ${owner}
         ORDER BY created_at DESC`);
    return rows.map((row) => ({
        ...shape(row),
        first_message_at: row.first_message_at instanceof Date
            ? row.first_message_at.toISOString()
            : (row.first_message_at || null),
    }));
}

/** live (accepting mail), consumed (first_message_only and it has taken one) or expired. */
function stateOf(row, now = () => Date.now()) {
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= now()) return 'expired';
    if (row.first_message_only && row.first_message_at) return 'consumed';
    return 'live';
}

/**
 * Thrown when a burner's time runs out while it is being read. Its expiry is the last word: what was read on the way
 * is dropped, not served, and nothing more is read. The route answers 410 mail.burner_expired.
 */
function expiredError() {
    const err = new Error('the burner has expired');
    err.code = 'mail.burner_expired';
    err.status = 410;
    return err;
}

/** Stop the read here when the burner has expired by now. */
function assertLive(burner, now) {
    if (stateOf(burner, now) === 'expired') throw expiredError();
}

/** One burner, whoever's it is. The caller decides what it may do with it. */
async function findBurner({ db, id }) {
    const row = await db.maybe(sql`
        SELECT id, owner_subject, address, token_hash, guest_id, expires_at, first_message_only, first_message_at, created_at
          FROM mail_burners WHERE id = ${id}`);
    return row || null;
}

/**
 * The burner, if the caller may see it.
 *
 * A person may see their own burners. The holder of the burner's token may see that burner and nothing else — the
 * token is what an account-less burner is read with. Anybody else gets nothing: there is no answer that says
 * "this exists but is not yours".
 */
async function authorizeBurner({ db, id, owner = null, token = null }) {
    const row = await findBurner({ db, id });
    if (!row) return null;
    if (owner && row.owner_subject && row.owner_subject === owner) return row;
    if (token && row.token_hash) {
        const given = Buffer.from(hashToken(token));
        const known = Buffer.from(row.token_hash);
        if (given.length === known.length && crypto.timingSafeEqual(given, known)) return row;
    }
    return null;
}

/** The mailbox of a burner: its own directory account, addressed by the burner address itself. */
async function mailboxOf({ burner }) {
    return burner.address;
}

/**
 * A burner made for one message stops accepting after it has taken one.
 *
 * The mail server decides what an address accepts, and it decides by reading the directory. Once the service has
 * seen the burner's one message it writes the time down, the address leaves the directory view, and the mail
 * server is told to forget what it cached: the next letter bounces.
 */
async function consumeIfFirstOnly({ db, stalwart, burner, messages = [], now = () => Date.now() }) {
    if (!burner || !burner.first_message_only || burner.first_message_at) return false;
    if (!messages.length) return false;
    // An expired burner is expired, not "used": its row is left for the purge as it is.
    const row = await db.maybe(sql`
        UPDATE mail_burners SET first_message_at = now()
         WHERE id = ${burner.id} AND first_message_at IS NULL
           AND expires_at > ${new Date(now()).toISOString()}
        RETURNING id, first_message_at`);
    if (!row) return false;
    burner.first_message_at = row.first_message_at;
    if (stalwart) {
        try {
            await stalwart.invalidateCaches();
        } catch (err) {
            (console.warn || console.log)(`[mail] the mail server did not take the cache notice: ${err && err.message}`);
        }
    }
    return true;
}

/**
 * The messages sent to a burner, newest first. The whole account belongs to this one burner, so it is read with no
 * recipient matching. The expiry is checked before the mail server is asked and again before anything it answered is
 * written down or returned: a burner that expires during the read throws mail.burner_expired.
 */
async function burnerMessages({ db, stalwart, events, burner, limit = 20, now = () => Date.now() }) {
    assertLive(burner, now);
    const mailbox = await mailboxOf({ burner });
    const messages = await stalwart.listMessages({ mailboxAddress: mailbox, recipient: null, limit });
    assertLive(burner, now);
    await observe({ db, events, owner: burner.owner_subject || null, address: burner.address, messages });
    await consumeIfFirstOnly({ db, stalwart, burner, messages, now });
    return messages.map(summary);
}

/**
 * The newest verification code in a burner's mail.
 *
 * The body is fetched, read by the extractor and dropped: it is never written down, never logged and never sent
 * anywhere. A message without a code gives no code.
 */
async function burnerCode({ db, stalwart, events, burner, now = () => Date.now() }) {
    assertLive(burner, now);
    const mailbox = await mailboxOf({ burner });
    if (!mailbox) return null;
    // No recipient filtering: the account is the burner. A sender's To/Cc/Delivered-To cannot choose another
    // burner's mailbox, and the account is never shared with another address.
    const messages = await stalwart.listMessages({ mailboxAddress: mailbox, limit: 5 });
    assertLive(burner, now);
    if (!messages.length) return null;
    await observe({ db, events, owner: burner.owner_subject || null, address: burner.address, messages });
    await consumeIfFirstOnly({ db, stalwart, burner, messages, now });
    for (const message of messages) {
        // Every body fetch is a read of the burner's mail: none after its expiry, and none served from after it.
        assertLive(burner, now);
        const body = await stalwart.messageBody({ mailboxAddress: mailbox, id: message.id });
        assertLive(burner, now);
        const found = extractCode({ subject: message.subject, text: body.text, html: body.html });
        if (found) {
            return {
                code: found.code,
                message_id: message.id,
                received_at: message.receivedAt || null,
                from: (message.from || [])[0] || null,
            };
        }
    }
    return null;
}

module.exports = {
    EXPIRIES,
    ANON_EXPIRY,
    createBurner,
    listBurners,
    listBurnerRows,
    stateOf,
    expiredError,
    findBurner,
    authorizeBurner,
    mailboxOf,
    burnerMessages,
    burnerCode,
    consumeIfFirstOnly,
    expiryMs,
    shape,
    hashToken,
};
