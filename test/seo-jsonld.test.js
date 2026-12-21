'use strict';
/**
 * openvibe.email's home page describes the site as well as the tool it is: the shared WebSite node (one @id and one
 * publisher across OpenVibe, so a search engine sees one network and not sixty-five sites) and the page that is part
 * of it, beside the WebApplication the page always carried.
 *
 * There is no SearchAction on purpose: the page has no search, and a rule that names a route that does not exist is
 * worse than no rule.
 *
 *   node --test test/seo-jsonld.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const { boot } = require('./helpers/boot');

/** The JSON-LD blocks on a page, parsed. */
const blocks = (html) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]));

test('the home page describes the site and the page on it', async (t) => {
    const s = await boot();
    t.after(() => s.close());
    const r = await s.get('/');
    assert.strictEqual(r.status, 200);
    const nodes = blocks(r.text);
    const site = nodes.find((n) => n['@type'] === 'WebSite');
    assert.ok(site, 'the home page carries the WebSite node');
    assert.strictEqual(site.name, 'OpenVibe.Email');
    assert.strictEqual(site.url, 'https://openvibe.email');
    assert.strictEqual(site['@id'], 'https://openvibe.email#site');
    assert.deepStrictEqual(site.publisher, { '@id': 'https://openvibe.network/#org' }, 'the shared publisher');
    const page = nodes.find((n) => n['@type'] === 'WebPage');
    assert.ok(page, 'and the page that is part of it');
    assert.deepStrictEqual(page.isPartOf, { '@id': 'https://openvibe.email#site' });
    // One OpenVibe across the network: a page with a WebSite and no Organization gets the shared one.
    const org = nodes.find((n) => n['@type'] === 'Organization');
    assert.ok(org, 'the shared Organization is on the page');
    assert.strictEqual(org['@id'], 'https://openvibe.network/#org');
    // The tool shape stays: a ten-minute address is free, and the page says so.
    const app = nodes.find((n) => n['@type'] === 'WebApplication');
    assert.ok(app, 'the WebApplication node stays');
    assert.strictEqual(app.applicationCategory, 'CommunicationApplication');
    assert.strictEqual(app.offers.price, '0');
    assert.strictEqual(site.potentialAction, undefined, 'no search action: the page has no search');
});
