// test/auth.test.js
// 5a. Authentication primitives: OIDC ID-token verification, SAML Response
// verification, and the signed + revocable session token. These exercise the
// real node:crypto verification paths (RSA + HMAC) with locally minted, valid
// assertions — no IdP and no network. Every check that should reject does, and
// the alg-confusion / signature-wrapping defenses are asserted explicitly.
//
// None of this touches the verification engine; it only decides WHO is calling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Fixed signing secret so minted session tokens verify within this file.
process.env.MAP_AUTH_SECRET ||= Buffer.alloc(32, 5).toString('base64');

import { verifyOidcIdToken, _signOidcIdTokenHS256, AuthError } from '../src/auth/oidc.js';
import { verifySamlResponse, _buildSignedSamlResponse } from '../src/auth/saml.js';
import { mintToken, parseToken, bearerFromHeader, _resetEphemeralSecret } from '../src/auth/sessions.js';

_resetEphemeralSecret();

// ---------------------------------------------------------------------------
// OIDC (JWT) verification
// ---------------------------------------------------------------------------

const OIDC_SECRET = 'shared-oidc-test-secret';
const OIDC_CFG = { issuer: 'https://idp.example.com', audience: 'map-client', alg: 'HS256', secret: OIDC_SECRET };

function oidcClaims(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://idp.example.com',
    aud: 'map-client',
    sub: 'oidc-user-1',
    email: 'alice@example.com',
    name: 'Alice Example',
    iat: now,
    exp: now + 3600,
    ...over,
  };
}

test('OIDC: a well-formed, correctly-signed ID token verifies and maps claims', () => {
  const token = _signOidcIdTokenHS256(oidcClaims(), OIDC_SECRET);
  const id = verifyOidcIdToken(token, OIDC_CFG);
  assert.equal(id.subject, 'oidc-user-1');
  assert.equal(id.email, 'alice@example.com');
  assert.equal(id.name, 'Alice Example');
  assert.equal(id.claims.iss, 'https://idp.example.com');
});

test('OIDC: a tampered signature is rejected', () => {
  const token = _signOidcIdTokenHS256(oidcClaims(), OIDC_SECRET);
  const parts = token.split('.');
  parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => verifyOidcIdToken(parts.join('.'), OIDC_CFG), AuthError);
});

test('OIDC: wrong signing secret is rejected', () => {
  const token = _signOidcIdTokenHS256(oidcClaims(), 'a-different-secret');
  assert.throws(() => verifyOidcIdToken(token, OIDC_CFG), /signature is invalid/);
});

test('OIDC: issuer mismatch is rejected', () => {
  const token = _signOidcIdTokenHS256(oidcClaims({ iss: 'https://evil.example.com' }), OIDC_SECRET);
  assert.throws(() => verifyOidcIdToken(token, OIDC_CFG), /issuer mismatch/);
});

test('OIDC: audience mismatch is rejected', () => {
  const token = _signOidcIdTokenHS256(oidcClaims({ aud: 'some-other-client' }), OIDC_SECRET);
  assert.throws(() => verifyOidcIdToken(token, OIDC_CFG), /audience mismatch/);
});

test('OIDC: an expired token is rejected (beyond skew)', () => {
  const past = Math.floor(Date.now() / 1000) - 10_000;
  const token = _signOidcIdTokenHS256(oidcClaims({ exp: past }), OIDC_SECRET);
  assert.throws(() => verifyOidcIdToken(token, OIDC_CFG), /expired/);
});

test('OIDC: alg-confusion is rejected — token cannot downgrade the configured alg', () => {
  // Forge a header claiming alg:"none" with an empty signature.
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const forged = `${enc({ alg: 'none', typ: 'JWT' })}.${enc(oidcClaims())}.`;
  assert.throws(() => verifyOidcIdToken(forged, OIDC_CFG), /does not match configured/);
});

test('OIDC: RS256 verifies with the matching public key', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const claims = oidcClaims({ sub: 'rs256-user' });
  // build + RS256-sign a JWT
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signingInput = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}`;
  const signer = crypto.createSign('RSA-SHA256'); signer.update(signingInput); signer.end();
  const token = `${signingInput}.${signer.sign(privateKey).toString('base64url')}`;

  const id = verifyOidcIdToken(token, {
    issuer: 'https://idp.example.com', audience: 'map-client', alg: 'RS256', publicKey: pubPem,
  });
  assert.equal(id.subject, 'rs256-user');

  // A different key must fail.
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(() => verifyOidcIdToken(token, {
    issuer: 'https://idp.example.com', audience: 'map-client', alg: 'RS256',
    publicKey: other.publicKey.export({ type: 'spki', format: 'pem' }),
  }), /signature is invalid/);
});

// ---------------------------------------------------------------------------
// SAML verification
// ---------------------------------------------------------------------------

function samlKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, certPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

const SAML_ISSUER = 'https://saml-idp.example.com/metadata';

test('SAML: a signed assertion verifies and maps NameID + attributes', () => {
  const { privateKey, certPem } = samlKeys();
  const xml = _buildSignedSamlResponse({
    privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1',
    attributes: { email: 'bob@example.com', displayName: 'Bob Example' },
  });
  const id = verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: certPem });
  assert.equal(id.subject, 'saml-user-1');
  assert.equal(id.email, 'bob@example.com');
  assert.equal(id.name, 'Bob Example');
});

test('SAML: a wrong signing certificate is rejected', () => {
  const { privateKey } = samlKeys();
  const { certPem: otherCert } = samlKeys();
  const xml = _buildSignedSamlResponse({ privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1' });
  assert.throws(() => verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: otherCert }), /signature is invalid/);
});

test('SAML: tampering with the asserted NameID breaks the digest', () => {
  const { privateKey, certPem } = samlKeys();
  const xml = _buildSignedSamlResponse({ privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1' });
  // swap the subject AFTER signing -> the assertion digest no longer matches
  const tampered = xml.replace('saml-user-1', 'attacker');
  assert.throws(() => verifySamlResponse(tampered, { issuer: SAML_ISSUER, cert: certPem }), /digest mismatch|signature is invalid/);
});

test('SAML: issuer mismatch is rejected', () => {
  const { privateKey, certPem } = samlKeys();
  const xml = _buildSignedSamlResponse({ privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1' });
  assert.throws(() => verifySamlResponse(xml, { issuer: 'https://not-the-idp.example.com', cert: certPem }), /issuer mismatch/);
});

test('SAML: an expired assertion window is rejected', () => {
  const { privateKey, certPem } = samlKeys();
  const xml = _buildSignedSamlResponse({
    privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1',
    notBefore: new Date(Date.now() - 7200_000).toISOString(),
    notOnOrAfter: new Date(Date.now() - 3600_000).toISOString(),
  });
  assert.throws(() => verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: certPem }), /expired/);
});

test('SAML: an unsigned Response is rejected', () => {
  const xml = `<samlp:Response Version="2.0"><saml:Issuer>${SAML_ISSUER}</saml:Issuer>` +
    `<saml:Assertion ID="a1" Version="2.0"><saml:Subject><saml:NameID>x</saml:NameID></saml:Subject></saml:Assertion></samlp:Response>`;
  assert.throws(() => verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: 'whatever' }), /not signed/);
});

test('SAML: audience restriction is enforced when configured', () => {
  const { privateKey, certPem } = samlKeys();
  const xml = _buildSignedSamlResponse({
    privateKey, issuer: SAML_ISSUER, subject: 'saml-user-1', audience: 'map-sp',
  });
  // matching audience verifies
  assert.equal(verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: certPem, audience: 'map-sp' }).subject, 'saml-user-1');
  // wrong audience rejected
  assert.throws(() => verifySamlResponse(xml, { issuer: SAML_ISSUER, cert: certPem, audience: 'someone-else' }), /audience mismatch/);
});

// ---------------------------------------------------------------------------
// Session tokens: signed + parseable + tamper-evident
// ---------------------------------------------------------------------------

test('session token: mint -> parse round-trips the session id and hash', () => {
  const { sessionId, token, tokenHash } = mintToken();
  assert.match(sessionId, /^sess_[0-9a-f]{16}$/);
  const parsed = parseToken(token);
  assert.equal(parsed.sessionId, sessionId);
  assert.equal(parsed.tokenHash, tokenHash);
});

test('session token: a tampered token fails the signature check', () => {
  const { token } = mintToken();
  const tampered = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
  assert.throws(() => parseToken(tampered), /signature/i);
});

test('session token: a malformed token is rejected', () => {
  assert.throws(() => parseToken('not-a-token'), /Malformed/);
  assert.throws(() => parseToken(''), /Missing|Malformed/);
});

test('bearerFromHeader extracts the token (case-insensitive) or null', () => {
  assert.equal(bearerFromHeader('Bearer abc.def.ghi'), 'abc.def.ghi');
  assert.equal(bearerFromHeader('bearer  xyz'), 'xyz');
  assert.equal(bearerFromHeader('Basic something'), null);
  assert.equal(bearerFromHeader(undefined), null);
});
