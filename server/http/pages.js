'use strict';
/**
 * openvibe.email's page (Opus, 11-07): a ten-minute address that shows its code, for anyone, and a signed-in person's
 * own addresses. It is drawn by openvibe-shared/shell (the navbar, the footer, the theme), complete without
 * JavaScript except for the parts that need the API, and it says only what M1 does today: it receives, shows a code,
 * and never shows a message body.
 *
 *   GET /           the page
 *   GET /css/*, /js/*   its own files, by content hash (immutable when the hash matches)
 *   GET /shared/*   openvibe-shared's files
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const shell = require('openvibe-shared/shell');
const seo = require('openvibe-shared/seo');
const ovServe = require('openvibe-shared/serve');
const cache = require('openvibe-shared/cache-policy');
const contracts = require('openvibe-contracts');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const NETWORK_URL = 'https://openvibe.network';

/**
 * The navbar's service id and display name from the site block in OpenVibe.Contracts (the `mail` manifest), with the
 * names the page shipped with before that manifest existed. The site block says "Email", so the page reads
 * "OpenVibe.Email"; the service id is what Shared's navbar, history and theme use.
 */
function siteIdentity(manifest) {
    const short = manifest && manifest.site && manifest.site.name;
    return {
        service: (manifest && manifest.id) || 'mail',
        name: short ? (/^Open[A-Z]/.test(short) ? short : `OpenVibe.${short}`) : 'OpenVibe.Email',
    };
}
const SITE = siteIdentity(contracts.services && contracts.services.get && contracts.services.get('mail'));
const SITE_NAME = SITE.name;
const SERVICE = SITE.service;

const hashes = new Map();
function assetVersion(rel) {
    if (hashes.has(rel)) return hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing */ }
    hashes.set(rel, v);
    return v;
}
const asset = (rel) => `/${rel}?v=${assetVersion(rel)}`;

/** The page's own policy: its scripts, Shared's, Network's sign-in, and nothing framed. */
const CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://openvibe.network https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://openvibe.network https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: https://openvibe.network https://openvibe.media",
    "connect-src 'self' https://openvibe.network https://openvibe.media https://openvibe.chat https://openvibe.events https://cloudflareinsights.com",
    "frame-src 'self' https://openvibe.network https://openvibe.chat",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://openvibe.network",
].join('; ');

const BODY = fs.readFileSync(path.join(__dirname, '..', 'views', 'home.html'), 'utf8');
const { mailCopy } = require('./mail-copy');
const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function homePage(config) {
    const words = mailCopy(config);
    const body = BODY.replace('{{LEAD}}', escHtml(words.summary)).replace('{{SEND_LINE}}', escHtml(words.sendLine))
        .replace('{{SEND_RULE}}', escHtml(words.sendRule));
    const base = String(config.baseUrl || 'https://openvibe.email').replace(/\/+$/, '');
    const nav = {
        service: SERVICE,
        apiBase: NETWORK_URL,
        links: [{ label: 'Home', href: '/', active: true }],
        history: { type: 'page', title: SITE_NAME },
        silentLogin: `${base}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',
        logoutUrl: '/auth/logout?next={path}',
    };
    const footer = { service: SERVICE, variant: 'full', mount: '#ov-footer', brandName: SITE_NAME };
    return shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: `${SITE_NAME}: an address for every sign-up`,
        siteName: SITE_NAME,
        description: words.description,
        canonical: `${base}/`,
        robots: 'index, follow',
        // The page describes the site as well as the tool it is: the shared WebSite node (one @id and one publisher
        // across OpenVibe, so a search engine sees one network) and the page that is part of it, beside the
        // WebApplication the page always carried. No SearchAction: the page has no search, and a rule that names a
        // route that does not exist is worse than no rule.
        jsonLd: [
            seo.jsonLd.website({ name: SITE_NAME, url: base, description: words.description }),
            seo.jsonLd.webPage({ name: SITE_NAME, url: `${base}/`, description: words.description, siteUrl: base }),
            { '@context': 'https://schema.org', '@type': 'WebApplication', name: SITE_NAME, url: `${base}/`, applicationCategory: 'CommunicationApplication', offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } },
        ],
        home: '/',
        navLinks: nav.links,
        navbar: nav,
        footer,
        head: `<meta name="referrer" content="strict-origin-when-cross-origin">
<link rel="stylesheet" href="${ovServe.url('kit.css')}">
<link rel="stylesheet" href="${asset('css/mail.css')}">
<script src="${asset('js/mail.js')}" defer></script>`,
        body: `<a class="skip" href="#main">Skip to content</a>
<div id="navbar-mount"></div>
${body}
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the Frame is optional */ }
});
</script>`,
    });
}

/**
 * The inbox (M1.5): the shell public/js/inbox.js fills from /api/v1/me/mail/*. Its policy differs from the home page's
 * in one way: a message's frame inherits it, so img-src allows https images, which the frame's own policy keeps off
 * until the person asks to show them (public/js/inbox.js frameFor).
 */
const INBOX_CSP = CSP.replace("img-src 'self' data: https://openvibe.network https://openvibe.media", "img-src 'self' data: blob: https:");

function inboxPage(config, settings = false) {
    const base = String(config.baseUrl || 'https://openvibe.email').replace(/\/+$/, '');
    const nav = {
        service: SERVICE,
        apiBase: NETWORK_URL,
        links: [{ label: 'Home', href: '/' }, { label: 'Inbox', href: '/inbox', active: !settings }, { label: 'Settings', href: '/inbox/settings', active: settings }],
        history: { type: 'page', title: `Inbox · ${SITE_NAME}` },
        silentLogin: `${base}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',
        logoutUrl: '/auth/logout?next={path}',
    };
    return shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: `${settings ? 'Settings' : 'Inbox'} · ${SITE_NAME}`,
        siteName: SITE_NAME,
        description: 'The mail that came to your mailbox, your masks and your agents.',
        canonical: `${base}/inbox${settings ? '/settings' : ''}`,
        robots: 'noindex, nofollow',
        home: '/',
        navLinks: nav.links,
        navbar: nav,
        head: `<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="${ovServe.url('kit.css')}">
<link rel="stylesheet" href="${asset('css/inbox.css')}">
<script src="${asset('js/compose.js')}" defer></script>
<script src="${asset('js/inbox.js')}" defer></script>`,
        body: `<div id="navbar-mount"></div>
<main data-mail-inbox ${settings ? 'data-mail-settings' : ''} id="main"><section data-mail-addresses aria-label="Your addresses"></section><section data-mail-list aria-label="Messages"></section><section data-mail-read aria-label="The message"></section></main>
<script type="application/json" id="mail-data">{}</script>
<script>window.__OV_PAGE = ${JSON.stringify({ navbar: nav }).replace(/</g, '\\u003c')};</script>`,
    });
}

function providerAdminPage(config) {
    const base = String(config.baseUrl || 'https://openvibe.email').replace(/\/+$/, '');
    const nav = { service: SERVICE, apiBase: NETWORK_URL, links: [{ label: 'Home', href: '/' }, { label: 'Inbox', href: '/inbox' }, { label: 'Mail providers', href: '/admin/mail/providers', active: true }], history: { type: 'page', title: 'Mail providers' }, silentLogin: `${base}/auth/login?silent=1&next={url}`, sessionUrl: '/auth/me', loginUrl: '/auth/login?next={path}', logoutUrl: '/auth/logout?next={path}' };
    return shell.page({
        name: SITE_NAME, lang: 'en', title: `Mail providers · ${SITE_NAME}`, siteName: SITE_NAME,
        description: 'Owner controls for outbound mail providers and monthly budgets.', canonical: `${base}/admin/mail/providers`,
        robots: 'noindex, nofollow', home: '/', navLinks: nav.links, navbar: nav,
        head: `<meta name="referrer" content="no-referrer"><link rel="stylesheet" href="${ovServe.url('kit.css')}"><link rel="stylesheet" href="${asset('css/mail.css')}"><script src="${asset('js/mail-providers.js')}" defer></script>`,
        body: `<div id="navbar-mount"></div><main id="main" data-mail-provider-admin><h1>Outbound mail providers</h1><p>External delivery stays closed unless MAIL_OUTBOUND is enabled by the service operator. Every paid provider needs a monthly cap.</p><p data-status role="status">Loading provider settings…</p><section aria-labelledby="spam-heading"><h2 id="spam-heading">Person mail spam scoring</h2><p>Stalwart checks every person message before delivery. Scores at or above hold are returned for editing; scores at or above refuse are rejected.</p><form data-spam-form><label>Hold score <input name="hold_score" type="number" min="0" max="100" step="0.1" required></label><label>Refuse score <input name="refuse_score" type="number" min="0.1" max="200" step="0.1" required></label><button type="submit">Save spam thresholds</button></form></section><section aria-labelledby="configured-heading"><h2 id="configured-heading">Configured providers</h2><p>Webhook URL appears on each provider card. Use Resend/Svix or MailerSend HMAC verification, Postmark/Mailjet Basic Auth, or the owner-configured shared webhook secret for providers without a documented signature. SES also needs its configured SNS topic ARN.</p><div data-provider-list></div></section><section aria-labelledby="dns-heading"><h2 id="dns-heading">Mail domains and DNS</h2><form data-domain-form><label>Domain <input name="domain" required maxlength="253" placeholder="example.com"></label><label>Provider <select name="provider_id" data-domain-providers required></select></label><label>DKIM and verification DNS records (JSON) <textarea name="dkim_records" rows="5">[]</textarea></label><label>Return-path hostname <input name="return_path" maxlength="253" placeholder="bounce.example.com"></label><label>SPF include hostname <input name="spf_include" maxlength="253" placeholder="spf.provider.example"></label><button type="submit">Save domain records</button></form><div data-domain-status></div></section><section aria-labelledby="add-heading"><h2 id="add-heading">Add mail provider</h2><form data-provider-form><label>Provider <select name="adapter"><option value="smtp">Generic SMTP</option><option value="ses">Amazon SES v2</option><option value="cloudflare">Cloudflare Email Sending</option><option value="brevo">Brevo</option><option value="mailjet">Mailjet</option><option value="mailersend">MailerSend</option><option value="resend">Resend</option><option value="smtp2go">SMTP2GO</option><option value="zeptomail">Zoho ZeptoMail</option><option value="postmark">Postmark</option></select></label><label>Name <input name="name" required maxlength="100"></label><label>SMTP host (generic SMTP only) <input name="host" maxlength="253"></label><label>Port <input name="port" type="number" min="1" max="65535" value="587" required></label><label>Username <input name="username" maxlength="200"></label><label>Credential (API token, or JSON for SES/Mailjet) <input name="password" type="password" autocomplete="new-password"></label><label>Webhook secret or Basic Auth credential (except Amazon SNS) <input name="webhook_secret" type="password" autocomplete="new-password"></label><label>Provider settings JSON, such as {"account_id":"…"}, {"region":"us-east-1","sns_topic_arn":"arn:aws:sns:…"} <input name="settings_json" value="{}"></label><label>Free messages each day (0 = no separate daily cap) <input name="free_daily" type="number" min="0" value="0"></label><label>Free messages each month <input name="free_monthly" type="number" min="0" value="0"></label><label>Price per 1,000 after free allowance (USD) <input name="price_per_thousand" type="number" min="0" step="0.000001" value="0"></label><label>Monthly budget cap (USD) <input name="monthly_budget" type="number" min="0" step="0.01" value="0" required></label><label>Rate limit per minute <input name="rate_limit_per_minute" type="number" min="1" value="60" required></label><fieldset><legend>Enabled message kinds</legend><label><input name="kind" type="checkbox" value="system" checked> System mail</label><label><input name="kind" type="checkbox" value="person" checked> Person mail</label></fieldset><label>Priority <input name="priority" type="number" value="100"></label><label><input name="secure" type="checkbox"> TLS from connection (SMTP)</label><label><input name="starttls" type="checkbox" checked> Use STARTTLS when offered (SMTP)</label><label><input name="enabled" type="checkbox"> Enable provider</label><button type="submit">Save provider</button></form></section><p data-error role="alert" hidden></p></main><script>window.__OV_PAGE = ${JSON.stringify({ navbar: nav }).replace(/</g, '\\u003c')};</script>`,
    });
}

/** Mount the page, its files and Shared's. Before the API's 404 handler. */
function mountPages(app, { config }) {
    app.use('/shared', ovServe.handler());
    app.use(['/css', '/js'], (req, res, next) => {
        const rel = `${req.baseUrl.slice(1)}${req.path}`;
        res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!req.query.v && req.query.v === assetVersion(rel) }));
        next();
    });
    app.use('/css', express.static(path.join(PUBLIC_DIR, 'css'), { index: false, redirect: false }));
    app.use('/js', express.static(path.join(PUBLIC_DIR, 'js'), { index: false, redirect: false }));
    app.use(['/css', '/js'], (_req, res) => res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not found'));
    app.get('/inbox/settings', (req, res) => {
        if (!(req.user && req.user.subject_id)) return res.redirect(302, '/auth/login?next=%2Finbox%2Fsettings');
        res.set('Content-Security-Policy', INBOX_CSP).set('Cache-Control', 'private, no-store').type('html').send(inboxPage(config, true));
    });
    let inbox = null;
    app.get(['/inbox', '/inbox/:id'], (req, res) => {
        // A person's own mail: signed in, or sent to sign in and back here. The page is private and never cached.
        if (!(req.user && req.user.subject_id)) return res.redirect(302, `/auth/login?next=${encodeURIComponent(req.originalUrl || '/inbox')}`);
        inbox = inbox || inboxPage(config);
        res.set('Content-Security-Policy', INBOX_CSP);
        res.set('Cache-Control', 'private, no-store');
        res.type('html').send(inbox);
    });
    app.get('/admin/mail/providers', (req, res) => {
        if (!req.user || req.user.role !== 'owner') return res.status(404).type('text/plain').send('Not found');
        res.set('Content-Security-Policy', INBOX_CSP);
        res.set('Cache-Control', 'private, no-store');
        res.type('html').send(providerAdminPage(config));
    });
    // The icon every browser asks for (/favicon.ico), Shared's app icon, and the page for a path that is not here: the
    // vhost passes only its listed paths and shows /404.html for the rest (browser check 11-15: nginx's bare 404 page had
    // no language, and /favicon.ico was a 404 on every visit).
    const icon = require('openvibe-shared/app-icon').favicon({ site: 'network' });
    app.get(['/favicon.ico', '/favicon.svg'], (req, res) => res.set('Cache-Control', 'public, max-age=86400').type('image/svg+xml').send(icon));
    app.get('/404.html', (req, res) => {
        res.status(404).set('Content-Security-Policy', CSP).set('Cache-Control', 'no-store').type('html').send(notFoundPage());
    });
    let html = null;
    app.get('/', (req, res) => {
        html = html || homePage(config);
        res.set('Content-Security-Policy', CSP);
        res.set('Cache-Control', cache.htmlHeaders({ private: false }));
        res.type('html').send(html);
    });
}

/** A path openvibe.email does not have: the site's look, a language, the way home. */
function notFoundPage() {
    return shell.page({
        name: SITE_NAME,
        lang: 'en',
        title: `Not found · ${SITE_NAME}`,
        siteName: SITE_NAME,
        description: 'This page is not on openvibe.email.',
        robots: 'noindex',
        head: `<link rel="stylesheet" href="${ovServe.url('kit.css')}">\n<link rel="stylesheet" href="${asset('css/mail.css')}">`,
        body: `<main id="main" class="ovk-empty" style="max-width:640px;margin:12vh auto;padding:0 16px"><h1>Not found</h1><p>This page is not on openvibe.email. It may have moved, or the link may be old.</p><p><a class="ovk-btn ovk-btn--primary" href="/">Go to openvibe.email</a></p></main>`,
    });
}

module.exports = { mountPages, notFoundPage, homePage, inboxPage, providerAdminPage, siteIdentity, CSP, INBOX_CSP, asset };
