'use strict';
// A home card with a link is that link from edge to edge (12-09, UI note #425: Open your inbox and Make one in your inbox
// hit at 107 x 19 and 153 x 19 inside cards over 150 px tall).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'mail.css'), 'utf8');
assert.match(css, /\.ml-card \{ position: relative; \}/, 'the card holds the link\'s hit area');
assert.match(css, /\.ml-card-link::after \{ content: ""; position: absolute; inset: 0;/, 'the link takes the whole card');
assert.match(css, /\.ml-card-link:focus-visible::after \{ outline: 2px solid/, 'its focus ring goes round the card');
console.log('card-link-whole: a home card with a link is that link from edge to edge: passed');
