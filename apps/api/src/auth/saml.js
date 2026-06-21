// auth/saml.js
// SAML 2.0 sign-in: verify a signed SAML Response from an IdP and map the
// asserted NameID + attributes to a principal. Dependency-free — the XML
// signature is checked with node:crypto.
//
// What is verified, in order (any failure rejects — never a softer fallback):
//   1. The <SignedInfo> is signed by the IdP. We RSA-SHA256-verify the
//      SignatureValue over the SignedInfo bytes using the configured IdP cert.
//   2. The signed Reference's DigestValue matches a SHA-256 over the referenced
//      element's bytes, and that Reference URI points at the element we read the
//      assertion from (so the signature actually covers the assertion, not some
//      unsigned sibling — the classic SAML signature-wrapping defense).
//   3. The assertion's <Conditions> window (NotBefore / NotOnOrAfter) is current
//      within a small clock-skew tolerance.
//   4. Issuer matches the configured entityId/issuer.
//
// CANONICALIZATION NOTE. A fully general implementation would apply Exclusive
// XML Canonicalization (C14N) before hashing/verifying. To stay dependency-free
// we verify over the element's serialized bytes as transmitted, which is correct
// for IdP responses that emit already-canonical XML (no superfluous namespaces
// to inherit, stable attribute order). The signing helper below produces bytes
// the same way, so the round-trip is a real RSA signature check rather than a
// stub. Swapping in a C14N step later does not change this module's surface.
//
// None of this touches the verification engine; it only decides *who* is calling.

import crypto from 'node:crypto';
import { AuthError } from './oidc.js';
import { AUTH_CLOCK_SKEW_SECONDS } from '../config.js';

// --- tiny, defensive XML helpers (no parser dependency) ---------------------
// These operate on the literal document bytes. They are deliberately strict and
// only support the shapes a SAML Response actually uses.

function stripComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

// Extract the inner+outer of the first element matching a local name (ignoring
// namespace prefix). Returns { outer, inner, attrs, start, end } or null.
function findElement(xml, localName) {
  // match <prefix:Local ...> ... </prefix:Local>  OR a self-closing form
  const open = new RegExp(`<([\\w.-]+:)?${localName}(\\s[^>]*?)?(/)?>`, 'g');
  const m = open.exec(xml);
  if (!m) return null;
  const startTagEnd = open.lastIndex;
  const attrs = m[2] || '';
  if (m[3] === '/') {
    // self-closing
    return { outer: m[0], inner: '', attrs, start: m.index, end: startTagEnd };
  }
  const prefix = m[1] || '';
  const close = `</${prefix}${localName}>`;
  const closeIdx = xml.indexOf(close, startTagEnd);
  if (closeIdx === -1) return null;
  const end = closeIdx + close.length;
  return {
    outer: xml.slice(m.index, end),
    inner: xml.slice(startTagEnd, closeIdx),
    attrs,
    start: m.index,
    end,
  };
}

function attrValue(attrString, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrString || '');
  return m ? m[1] : null;
}

function textOf(xml, localName) {
  const el = findElement(xml, localName);
  return el ? el.inner.trim() : null;
}

// Decode the handful of XML entities that appear in NameID / attribute text.
function xmlDecode(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function pemFromCert(certOrPem) {
  const s = String(certOrPem).trim();
  if (s.includes('BEGIN CERTIFICATE') || s.includes('BEGIN PUBLIC KEY')) return s;
  // bare base64 (as in <X509Certificate>): wrap it
  const body = s.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n') || s;
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

/**
 * Verify a SAML Response and return the asserted principal.
 *
 * @param {string} xml          the raw (already base64-decoded) SAML Response XML
 * @param {object} cfg
 * @param {string} cfg.issuer   expected <Issuer> (IdP entityID)
 * @param {string} cfg.cert     IdP signing certificate (PEM or bare base64) or public key PEM
 * @param {string|string[]} [cfg.audience]  expected <Audience> (optional check)
 * @param {number} [nowMs]      injectable clock for tests
 * @returns {{ subject, email, name, attributes }}
 */
export function verifySamlResponse(xml, cfg = {}, nowMs = Date.now()) {
  if (typeof xml !== 'string' || !/<([\w.-]+:)?Response[\s>]/.test(xml)) {
    throw new AuthError('SAML payload is not a Response document.');
  }
  const doc = stripComments(xml);

  // The assertion carries identity. Real IdPs sign either the Response or the
  // Assertion; we require a signed Assertion (the common, safest choice).
  const assertion = findElement(doc, 'Assertion');
  if (!assertion) throw new AuthError('SAML Response has no Assertion.');

  const signature = findElement(assertion.outer, 'Signature');
  if (!signature) throw new AuthError('SAML Assertion is not signed.');

  const signedInfo = findElement(signature.outer, 'SignedInfo');
  if (!signedInfo) throw new AuthError('Signature has no SignedInfo.');
  const signatureValue = textOf(signature.inner, 'SignatureValue');
  if (!signatureValue) throw new AuthError('Signature has no SignatureValue.');

  const key = cfg.cert ? pemFromCert(cfg.cert) : (cfg.publicKey ? cfg.publicKey : null);
  if (!key) throw new AuthError('SAML verification requires the IdP signing certificate.');

  // 1) RSA-SHA256 verify the SignedInfo bytes.
  const v = crypto.createVerify('RSA-SHA256');
  v.update(Buffer.from(signedInfo.outer, 'utf8'));
  v.end();
  let sigOk = false;
  try { sigOk = v.verify(key, Buffer.from(signatureValue.replace(/\s+/g, ''), 'base64')); }
  catch { sigOk = false; }
  if (!sigOk) throw new AuthError('SAML signature is invalid.');

  // 2) The signed Reference must point at THIS assertion and its digest must
  // match — defeats signature-wrapping (a valid signature over a different,
  // injected element).
  const refEl = findElement(signedInfo.inner, 'Reference');
  const refUri = attrValue(refEl?.attrs, 'URI');
  const assertionId = attrValue(assertion.attrs, 'ID');
  if (refUri && refUri !== '' && refUri !== `#${assertionId}`) {
    throw new AuthError('Signed reference does not cover the assertion.');
  }
  const digestValue = textOf(signedInfo.inner, 'DigestValue');
  if (!digestValue) throw new AuthError('Signature has no DigestValue.');
  // Hash the assertion with its <Signature> removed (enveloped-signature
  // transform): the signature cannot cover itself.
  const assertionWithoutSig =
    assertion.outer.slice(0, assertion.outer.indexOf(signature.outer)) +
    assertion.outer.slice(assertion.outer.indexOf(signature.outer) + signature.outer.length);
  const computedDigest = crypto.createHash('sha256').update(Buffer.from(assertionWithoutSig, 'utf8')).digest('base64');
  if (computedDigest !== digestValue.replace(/\s+/g, '')) {
    throw new AuthError('SAML assertion digest mismatch.');
  }

  // 3) Conditions window.
  const conditions = findElement(assertion.inner, 'Conditions');
  const now = nowMs;
  const skewMs = AUTH_CLOCK_SKEW_SECONDS * 1000;
  if (conditions) {
    const nb = attrValue(conditions.attrs, 'NotBefore');
    const noa = attrValue(conditions.attrs, 'NotOnOrAfter');
    if (nb && now + skewMs < Date.parse(nb)) throw new AuthError('SAML assertion not yet valid.');
    if (noa && now - skewMs >= Date.parse(noa)) throw new AuthError('SAML assertion has expired.');

    // optional audience restriction
    if (cfg.audience) {
      const aud = textOf(conditions.inner, 'Audience');
      const accepted = Array.isArray(cfg.audience) ? cfg.audience : [cfg.audience];
      if (aud && !accepted.includes(aud)) throw new AuthError('SAML audience mismatch.');
    }
  }

  // 4) Issuer.
  const issuer = textOf(assertion.inner, 'Issuer') || textOf(doc, 'Issuer');
  if (!cfg.issuer || issuer !== cfg.issuer) throw new AuthError('SAML issuer mismatch.');

  // --- identity extraction ---
  const subjectEl = findElement(assertion.inner, 'Subject');
  const nameId = subjectEl ? textOf(subjectEl.inner, 'NameID') : null;
  if (!nameId) throw new AuthError('SAML assertion has no Subject/NameID.');

  // Attributes: <Attribute Name="..."><AttributeValue>v</AttributeValue></Attribute>
  const attributes = {};
  const attrStmt = findElement(assertion.inner, 'AttributeStatement');
  if (attrStmt) {
    const re = /<([\w.-]+:)?Attribute\b([^>]*)>([\s\S]*?)<\/([\w.-]+:)?Attribute>/g;
    let am;
    while ((am = re.exec(attrStmt.inner))) {
      const name = attrValue(am[2], 'Name');
      const val = textOf(am[3], 'AttributeValue');
      if (name) attributes[name] = val != null ? xmlDecode(val) : null;
    }
  }

  return {
    subject: xmlDecode(nameId),
    email: attributes.email || attributes.mail ||
      (/@/.test(nameId) ? xmlDecode(nameId) : null),
    name: attributes.displayName || attributes.name || attributes.cn || null,
    attributes,
  };
}

// --- test/helper: build + sign a minimal SAML assertion (NOT a request path) -
// Produces a Response whose Assertion is signed with the given RSA private key,
// in the same byte layout verifySamlResponse() checks. Lets the suite exercise
// real RSA verification without standing up an IdP.
export function _buildSignedSamlResponse({
  privateKey,
  issuer,
  subject,
  audience = null,
  attributes = {},
  notBefore = new Date(Date.now() - 60_000).toISOString(),
  notOnOrAfter = new Date(Date.now() + 5 * 60_000).toISOString(),
  assertionId = 'a' + crypto.randomUUID().replace(/-/g, ''),
}) {
  const attrXml = Object.entries(attributes)
    .map(([k, v]) =>
      `<saml:Attribute Name="${k}"><saml:AttributeValue>${String(v)}</saml:AttributeValue></saml:Attribute>`)
    .join('');
  const audienceXml = audience
    ? `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>`
    : '';

  // Assertion WITHOUT the signature — this is what gets digested.
  const assertionInner =
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<saml:Subject><saml:NameID>${subject}</saml:NameID></saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">${audienceXml}</saml:Conditions>` +
    `<saml:AttributeStatement>${attrXml}</saml:AttributeStatement>`;
  const assertionOpen = `<saml:Assertion ID="${assertionId}" Version="2.0">`;
  const assertionNoSig = `${assertionOpen}${assertionInner}</saml:Assertion>`;

  const digest = crypto.createHash('sha256').update(Buffer.from(assertionNoSig, 'utf8')).digest('base64');
  const signedInfo =
    `<ds:SignedInfo>` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>` +
    `<ds:Reference URI="#${assertionId}">` +
    `<ds:Transforms>` +
    `<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>` +
    `</ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>` +
    `<ds:DigestValue>${digest}</ds:DigestValue>` +
    `</ds:Reference>` +
    `</ds:SignedInfo>`;

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(Buffer.from(signedInfo, 'utf8'));
  signer.end();
  const signatureValue = signer.sign(privateKey).toString('base64');

  const signature =
    `<ds:Signature>${signedInfo}` +
    `<ds:SignatureValue>${signatureValue}</ds:SignatureValue>` +
    `</ds:Signature>`;

  // Insert the signature as the first child of the Assertion.
  const assertion = `${assertionOpen}${signature}${assertionInner}</saml:Assertion>`;
  return `<samlp:Response Version="2.0"><saml:Issuer>${issuer}</saml:Issuer>${assertion}</samlp:Response>`;
}
