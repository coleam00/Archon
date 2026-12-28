'use strict';
// Run with: node auth-service/test.js

const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');

// Fixed config so the server module loads without exported env vars.
// getRounds only parses the hash, so any well-formed bcrypt string works.
const ENV = {
  AUTH_USERNAME: 'admin',
  AUTH_PASSWORD_HASH: '$2a$04$WSh9gl2GN90kMtU2S3o9le05KEYZAhA47iUrxZgQBx6r99K9t1NHy',
  COOKIE_SECRET: 'test-cookie-secret',
  COOKIE_MAX_AGE: '3600',
};
Object.assign(process.env, ENV);

// Re-require server.js with env overrides, so its module constants pick them up.
function loadServer(overrides = {}) {
  Object.assign(process.env, ENV, overrides);
  delete require.cache[require.resolve('./server.js')];
  return require('./server.js');
}

// ── isSafeRedirect ─────────────────────────────────────────────────────────
const { isSafeRedirect } = require('./server.js');

// Safe paths (must return true)
assert.equal(isSafeRedirect('/'), true, 'root path');
assert.equal(isSafeRedirect('/dashboard'), true, 'normal path');
assert.equal(isSafeRedirect('/api/health'), true, 'nested path');
assert.equal(isSafeRedirect('/api/v1/resource'), true, 'deep nested path');

// Open redirect attempts (must return false)
assert.equal(isSafeRedirect('//evil.com'), false, 'protocol-relative //');
assert.equal(isSafeRedirect('/\\evil.com'), false, 'backslash after slash');
assert.equal(isSafeRedirect('https://evil.com'), false, 'absolute https');
assert.equal(isSafeRedirect('http://evil.com'), false, 'absolute http');
assert.equal(isSafeRedirect('javascript://'), false, 'javascript scheme');
assert.equal(isSafeRedirect('//'), false, 'bare //');
assert.equal(isSafeRedirect(''), false, 'empty string');
assert.equal(isSafeRedirect('relative/no-leading-slash'), false, 'no leading slash');

console.log('isSafeRedirect: all assertions passed');

// ── signCookie / verifyCookie ──────────────────────────────────────────────
const { signCookie, verifyCookie } = require('./server.js');

// Round-trip: sign then verify returns original value
const signed = signCookie('authenticated');
assert.equal(verifyCookie(signed), 'authenticated', 'valid cookie round-trip');

// Tampered signature returns null
const tampered = signed.slice(0, -3) + 'AAA';
assert.equal(verifyCookie(tampered), null, 'tampered signature returns null');

// Missing dot returns null
assert.equal(verifyCookie('nodothere'), null, 'missing dot returns null');

// Empty string returns null
assert.equal(verifyCookie(''), null, 'empty string returns null');

// Wrong secret returns null — construct a cookie signed with a different secret
const wrongSig = createHmac('sha256', 'wrong-secret').update('authenticated').digest('base64url');
assert.equal(verifyCookie(`authenticated.${wrongSig}`), null, 'wrong secret returns null');

console.log('signCookie/verifyCookie: all assertions passed');

// ── issueSession / sessionValid ────────────────────────────────────────────
const { issueSession, sessionValid } = require('./server.js');

// Expiry is COOKIE_MAX_AGE (3600) seconds after login
const session = issueSession(1000);
assert.equal(sessionValid(session, 1000 + 3599), true, 'session valid before expiry');
assert.equal(sessionValid(session, 1000 + 3600), false, 'session rejected at expiry');

// The pre-expiry cookie format, built exactly like issue #5256's reproduction
const legacySig = createHmac('sha256', ENV.COOKIE_SECRET)
  .update('authenticated')
  .digest('base64url');
assert.equal(sessionValid(`authenticated.${legacySig}`, 0), false, 'legacy cookie rejected');

// A correctly signed payload that is not an expiry
assert.equal(sessionValid(signCookie('authenticated'), 0), false, 'non-numeric payload rejected');

// Changing a credential ends existing sessions
const old = issueSession(1000);
assert.equal(
  loadServer({
    AUTH_PASSWORD_HASH: '$2a$04$Nrm03.8VKX3ZFh8XCdZ2qOFlYiCWzqz4WzhtQiph.GWHyKF3gNGAe',
  }).sessionValid(old, 1001),
  false,
  'session rejected after password hash change'
);
assert.equal(
  loadServer({ AUTH_USERNAME: 'someone-else' }).sessionValid(old, 1001),
  false,
  'session rejected after username change'
);
// Same credentials again: the rejections above came from the credentials, not a broken key
assert.equal(loadServer().sessionValid(old, 1001), true, 'session valid with original credentials');

console.log('issueSession/sessionValid: all assertions passed');
console.log('All tests passed.');
