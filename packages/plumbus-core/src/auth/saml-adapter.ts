import { createRequire } from 'node:module';
import type { Document as XmlDocument, Element as XmlElement } from '@xmldom/xmldom';
import type { AuthContext } from '../types/security.js';
import type { AuthAdapter } from './adapter.js';

const require = createRequire(import.meta.url);

interface CachedXmlDependencies {
  DOMParser: typeof import('@xmldom/xmldom')['DOMParser'];
  SignedXml: typeof import('xml-crypto')['SignedXml'];
  xpath: typeof import('xpath');
  parser: InstanceType<typeof import('@xmldom/xmldom')['DOMParser']>;
}

let cachedXmlDeps: CachedXmlDependencies | undefined;

function loadXmlDependencies(): CachedXmlDependencies {
  if (cachedXmlDeps) return cachedXmlDeps;
  const { DOMParser } = require('@xmldom/xmldom') as typeof import('@xmldom/xmldom');
  const { SignedXml } = require('xml-crypto') as typeof import('xml-crypto');
  const xpath = require('xpath') as typeof import('xpath');
  cachedXmlDeps = { DOMParser, SignedXml, xpath, parser: new DOMParser() };
  return cachedXmlDeps;
}

// ── SAML Adapter ──
// Validates SAML 2.0 assertions for authentication.
// Handles both Bearer token mode (base64-encoded assertion in Authorization header)
// and direct assertion processing via processSamlResponse().

export interface SamlAdapterConfig {
  /** IdP certificate (PEM format) for signature validation */
  idpCertificate: string;
  /** Expected SAML issuer (IdP entity ID) */
  issuer: string;
  /** Expected audience (SP entity ID / ACS URL) */
  audience: string;
  /** Assertion consumer endpoint; defaults to audience for compatibility. */
  recipient?: string;
  /** Explicit opt-in to IdP-initiated / bearer assertions without a request ID. */
  allowUnsolicited?: boolean;
  /** Optional atomic replay check for an application-owned synchronous shared store. */
  consumeAssertion?: (id: string, expiresAt: Date) => boolean;
  /** Attribute mapping for SAML claim extraction */
  attributeMapping?: Partial<SamlAttributeMapping>;
}

export interface SamlAttributeMapping {
  userId: string;
  email: string;
  roles: string;
  tenantId: string;
  displayName: string;
}

export interface SamlAuthResult extends AuthContext {
  /** Raw SAML attributes from the assertion */
  attributes: Record<string, string[]>;
  /** SAML NameID */
  nameId: string;
}

const defaultAttributeMapping: SamlAttributeMapping = {
  userId: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier',
  email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
  roles: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role',
  tenantId: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/tenantid',
  displayName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
};

const ASSERTION_XPATH =
  "//*[local-name()='Assertion' and namespace-uri()='urn:oasis:names:tc:SAML:2.0:assertion']";
const SIGNATURE_XPATH =
  "//*[local-name()='Signature' and namespace-uri()='http://www.w3.org/2000/09/xmldsig#']";

/** Bridge @xmldom/xmldom nodes to xpath / xml-crypto DOM typings. */
function asDomNode(node: XmlDocument | XmlElement): Node {
  return node as unknown as Node;
}

/**
 * SAML 2.0 auth adapter. Two modes of operation:
 *
 * 1. `authenticate(header)` — extracts a Bearer token containing a
 *    base64-encoded SAML assertion (used for API calls after SSO login).
 *
 * 2. `processSamlResponse(samlResponse)` — directly validates a SAML
 *    Response from the IdP (used in SSO callback handlers).
 */
export function createSamlAdapter(config: SamlAdapterConfig): AuthAdapter & {
  processSamlResponse(samlResponseB64: string, expectedRequestId?: string): SamlAuthResult | null;
} {
  const mapping = { ...defaultAttributeMapping, ...config.attributeMapping };
  const consumed = new Map<string, number>();
  let minExpiry = Number.POSITIVE_INFINITY;
  let lastSweep = 0;
  const recipient = config.recipient ?? config.audience;

  function parseAssertion(xml: string, expectedRequestId?: string): SamlAuthResult | null {
    let verified: { assertion: XmlElement; rawDoc: XmlDocument } | null;
    try {
      verified = verifySignedAssertion(xml, config.idpCertificate);
    } catch {
      return null;
    }
    if (!verified) return null;
    // Every check below reads the validated assertion element's own children, never the
    // whole document, so content nested elsewhere (Advice, a foreign wrapper) cannot stand
    // in for the assertion's Issuer, Conditions, Subject or attributes.
    const { assertion, rawDoc } = verified;

    const issuer = childElements(assertion, 'Issuer')[0]?.textContent?.trim();
    if (!issuer || issuer !== config.issuer) return null;

    const conditions = validateConditions(assertion, config.audience);
    if (!conditions) return null;
    if (!expectedRequestId && !config.allowUnsolicited) return null;
    const assertionId = assertion.getAttribute('ID');
    if (!assertionId) return null;
    const confirmation = selectBearerConfirmation(assertion, recipient, expectedRequestId);
    if (!confirmation) return null;
    const response = rawDoc.documentElement;
    if (response?.localName === 'Response') {
      if (response.getAttribute('Destination') !== recipient) return null;
      if (expectedRequestId && response.getAttribute('InResponseTo') !== expectedRequestId)
        return null;
    }
    const expiry = Math.min(confirmation.expiresAt, conditions.notOnOrAfter);
    const now = Date.now();
    const existingExpiresAt = consumed.get(assertionId);
    if (existingExpiresAt !== undefined && existingExpiresAt > now) return null;
    if (
      now >= minExpiry &&
      (consumed.size >= CONSUMED_ASSERTION_CAP || now - lastSweep >= CONSUMED_SWEEP_INTERVAL_MS)
    ) {
      let nextMin = Number.POSITIVE_INFINITY;
      for (const [id, expiresAt] of consumed) {
        if (expiresAt <= now) {
          consumed.delete(id);
        } else if (expiresAt < nextMin) {
          nextMin = expiresAt;
        }
      }
      minExpiry = nextMin;
      lastSweep = now;
    }
    if (consumed.size >= CONSUMED_ASSERTION_CAP) return null;
    if (config.consumeAssertion && config.consumeAssertion(assertionId, new Date(expiry)) !== true)
      return null;
    consumed.set(assertionId, expiry);
    if (expiry < minExpiry) minExpiry = expiry;

    const nameId = childElements(confirmation.subject, 'NameID')[0]?.textContent?.trim() ?? '';
    const attributes = extractAttributes(assertion);

    const userIdValues = attributes[mapping.userId] ?? [];
    const userId = userIdValues[0] ?? nameId;
    const roleValues = attributes[mapping.roles] ?? [];
    const tenantValues = attributes[mapping.tenantId] ?? [];

    return {
      userId,
      roles: roleValues,
      scopes: [],
      tenantId: tenantValues[0],
      provider: 'saml',
      authenticatedAt: new Date(),
      nameId,
      attributes,
    };
  }

  return {
    async authenticate(authorizationHeader: string | undefined): Promise<AuthContext | null> {
      if (!authorizationHeader) return null;
      if (!authorizationHeader.startsWith('Bearer ')) return null;
      const encoded = authorizationHeader.slice(7);

      let xml: string;
      try {
        xml = Buffer.from(encoded, 'base64').toString('utf-8');
      } catch {
        return null;
      }

      if (!xml.includes('saml') && !xml.includes('Assertion')) {
        return null;
      }

      return parseAssertion(xml);
    },

    processSamlResponse(
      samlResponseB64: string,
      expectedRequestId?: string,
    ): SamlAuthResult | null {
      let xml: string;
      try {
        xml = Buffer.from(samlResponseB64, 'base64').toString('utf-8');
      } catch {
        return null;
      }

      return parseAssertion(xml, expectedRequestId);
    },
  };
}

const CONSUMED_ASSERTION_CAP = 10_000;
const CONSUMED_SWEEP_INTERVAL_MS = 10_000;
const SAML_ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
/** The only SubjectConfirmation method accepted (SAML 2.0 Web Browser SSO profile). */
const SAML_BEARER_CONFIRMATION_METHOD = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';

/** Direct element children of `parent` in the SAML assertion namespace named `localName`. */
function childElements(parent: XmlElement, localName: string): XmlElement[] {
  const matches: XmlElement[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1) {
      const element = node as XmlElement;
      if (element.localName === localName && element.namespaceURI === SAML_ASSERTION_NS) {
        matches.push(element);
      }
    }
  }
  return matches;
}

/**
 * Find a `SubjectConfirmation` of the validated assertion's own `Subject` (its single direct
 * `Subject` child — never one nested in `Advice`, another assertion or a foreign wrapper)
 * whose `Method` is exactly the bearer method and whose `SubjectConfirmationData` validates
 * (Recipient, InResponseTo when a request ID is expected, and a future NotOnOrAfter).
 *
 * - An assertion with no `Subject`, or more than one, is rejected.
 * - A bearer confirmation must carry exactly one `SubjectConfirmationData`; one with none
 *   or several makes the whole assertion invalid (fail closed — it is not skipped).
 * - Confirmations with any other method — missing, holder-of-key, sender-vouches or
 *   anything else — are ignored: they cannot authenticate a bearer presentation, and their
 *   data is never consulted. When an assertion carries a non-bearer confirmation next to a
 *   valid bearer one, the bearer one is used.
 */
function selectBearerConfirmation(
  assertion: XmlElement,
  recipient: string,
  expectedRequestId: string | undefined,
): { expiresAt: number; subject: XmlElement } | null {
  const subjects = childElements(assertion, 'Subject');
  const subject = subjects[0];
  if (subjects.length !== 1 || !subject) return null;
  const bearers = childElements(subject, 'SubjectConfirmation').filter(
    (subjectConfirmation) =>
      subjectConfirmation.getAttribute('Method') === SAML_BEARER_CONFIRMATION_METHOD,
  );
  const bearerData: XmlElement[] = [];
  for (const bearer of bearers) {
    const data = childElements(bearer, 'SubjectConfirmationData');
    const only = data[0];
    if (data.length !== 1 || !only) return null;
    bearerData.push(only);
  }
  for (const confirmation of bearerData) {
    if (confirmation.getAttribute('Recipient') !== recipient) continue;
    if (expectedRequestId && confirmation.getAttribute('InResponseTo') !== expectedRequestId) {
      continue;
    }
    const expiresAt = Date.parse(confirmation.getAttribute('NotOnOrAfter') ?? '');
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) continue;
    return { expiresAt, subject };
  }
  return null;
}

/**
 * Verify the signature and return the signed assertion element itself (the single SAML
 * `Assertion` inside the one signed reference, which may be the assertion or its enclosing
 * `Response`) plus the raw document for Response-level checks.
 */
function verifySignedAssertion(
  xml: string,
  certPem: string,
): { assertion: XmlElement; rawDoc: XmlDocument } | null {
  const { parser, SignedXml, xpath } = loadXmlDependencies();
  const doc = parser.parseFromString(xml, 'text/xml');

  const assertions = xpath.select(ASSERTION_XPATH, asDomNode(doc)) as Node[];
  if (assertions.length !== 1) return null;

  const signatures = xpath.select(SIGNATURE_XPATH, asDomNode(doc)) as Node[];
  if (signatures.length !== 1) return null;

  const sig = new SignedXml({ publicCert: normalizeCertificate(certPem) });
  sig.loadSignature(signatures[0] as Node);
  if (!sig.checkSignature(xml)) return null;

  const signedRefs = sig.getSignedReferences();
  if (signedRefs.length !== 1) return null;

  const verifiedDoc = parser.parseFromString(signedRefs[0] ?? '', 'text/xml');
  const verifiedAssertions = xpath.select(
    ASSERTION_XPATH,
    asDomNode(verifiedDoc),
  ) as unknown as XmlElement[];
  const assertion = verifiedAssertions[0];
  if (verifiedAssertions.length !== 1 || !assertion) return null;

  return { assertion, rawDoc: doc };
}

function normalizeCertificate(cert: string): string {
  if (cert.includes('-----BEGIN')) return cert;
  const clean = cert.replace(/\s/g, '');
  const lines = clean.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----`;
}

/** The assertion's single direct `Conditions`, validated; its `NotOnOrAfter` in ms. */
function validateConditions(
  assertion: XmlElement,
  audience: string,
): { notOnOrAfter: number } | null {
  const conditionsNodes = childElements(assertion, 'Conditions');
  const conditions = conditionsNodes[0];
  if (conditionsNodes.length !== 1 || !conditions) return null;

  const notBefore = conditions.getAttribute('NotBefore');
  if (notBefore) {
    const notBeforeMs = new Date(notBefore).getTime();
    if (!Number.isFinite(notBeforeMs) || Date.now() < notBeforeMs) return null;
  }

  const notOnOrAfter = conditions.getAttribute('NotOnOrAfter');
  if (!notOnOrAfter) return null;
  const notOnOrAfterMs = new Date(notOnOrAfter).getTime();
  if (!Number.isFinite(notOnOrAfterMs) || Date.now() >= notOnOrAfterMs) return null;

  const audienceNodes = childElements(conditions, 'AudienceRestriction').flatMap((restriction) =>
    childElements(restriction, 'Audience'),
  );
  if (audienceNodes.length === 0) return null;
  const audienceValue = audienceNodes[0]?.textContent?.trim();
  if (!audienceValue || audienceValue !== audience) return null;

  return { notOnOrAfter: notOnOrAfterMs };
}

function collectAttributeValues(parent: XmlElement, values: string[]): void {
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== 1) continue;
    const element = node as XmlElement;
    if (element.localName === 'AttributeValue') {
      const text = element.textContent?.trim() ?? '';
      if (text.length > 0) values.push(text);
    }
    if (
      element.firstChild &&
      (element.firstChild.nodeType === 1 || element.firstChild.nextSibling)
    ) {
      collectAttributeValues(element, values);
    }
  }
}

/** Attributes of the assertion's own `AttributeStatement`s (not ones nested elsewhere). */
function extractAttributes(assertion: XmlElement): Record<string, string[]> {
  const attributes: Record<string, string[]> = {};
  for (const statement of childElements(assertion, 'AttributeStatement')) {
    for (const attr of childElements(statement, 'Attribute')) {
      const name = attr.getAttribute('Name');
      if (!name) continue;
      const values: string[] = [];
      collectAttributeValues(attr, values);
      attributes[name] = values;
    }
  }

  return attributes;
}
