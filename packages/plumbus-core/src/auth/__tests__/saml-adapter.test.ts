import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SignedXml } from 'xml-crypto';
import { createSamlAdapter } from '../saml-adapter.js';

const IDP_ENTITY_ID = 'https://idp.example.com';
const SP_ENTITY_ID = 'https://app.example.com';

// Generate a test RSA key pair for signing assertions
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;

// Use SPKI public key format (real certs would be X.509, but crypto.createPublicKey accepts SPKI too)
const certForAdapter = certPem;

function futureISO(minutes: number): string {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

function pastISO(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

/** Build a minimal SAML Response XML with attributes. */
function buildSamlResponse(opts: {
  issuer?: string;
  audience?: string;
  nameId?: string;
  attributes?: Record<string, string[]>;
  notBefore?: string;
  notOnOrAfter?: string;
  skipSignature?: boolean;
  includeConditions?: boolean;
}): string {
  const issuer = opts.issuer ?? IDP_ENTITY_ID;
  const audience = opts.audience ?? SP_ENTITY_ID;
  const nameId = opts.nameId ?? 'user@example.com';
  const notBefore = opts.notBefore ?? pastISO(1);
  const notOnOrAfter = opts.notOnOrAfter ?? futureISO(10);

  const assertionBody = buildAssertionBody({
    issuer,
    audience,
    nameId,
    attributes: opts.attributes,
    notBefore,
    notOnOrAfter,
    includeConditions: opts.includeConditions,
  });

  if (opts.skipSignature) {
    return `<samlp:Response Destination="${SP_ENTITY_ID}" InResponseTo="_request" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
<saml:Assertion>${assertionBody}</saml:Assertion>
</samlp:Response>`;
  }

  // Sign the assertion content
  return signSamlResponse(assertionBody);
}

/** Sign a SAML response with arbitrary key material (for KeyInfo-override tests). */
function signSamlResponseWithKey(
  assertionBody: string,
  opts: { privateKeyPem: string; publicCertPem: string; assertionId?: string },
): string {
  const id = opts.assertionId ?? `_${randomUUID().replace(/-/g, '')}`;
  const issueInstant = new Date().toISOString();
  const unsignedXml = `<samlp:Response Destination="${SP_ENTITY_ID}" InResponseTo="_request" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${issueInstant}">
${assertionBody}
</saml:Assertion>
</samlp:Response>`;

  const sig = new SignedXml({
    privateKey: opts.privateKeyPem,
    publicCert: opts.publicCertPem,
  });
  sig.signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  sig.canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  sig.addReference({
    xpath: `//*[@ID='${id}']`,
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    uri: `#${id}`,
  });
  sig.computeSignature(unsignedXml, {
    location: { reference: `//*[@ID='${id}']`, action: 'append' },
  });
  return sig.getSignedXml();
}

/** Sign a SAML response using xml-crypto (enveloped RSA-SHA256). */
function signSamlResponse(assertionBody: string, assertionId?: string): string {
  const id = assertionId ?? `_${randomUUID().replace(/-/g, '')}`;
  return signSamlResponseWithKey(assertionBody, {
    privateKeyPem,
    publicCertPem: certForAdapter,
    assertionId: id,
  });
}

const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const HOLDER_OF_KEY = 'urn:oasis:names:tc:SAML:2.0:cm:holder-of-key';
const SENDER_VOUCHES = 'urn:oasis:names:tc:SAML:2.0:cm:sender-vouches';

/** One `<saml:SubjectConfirmation>`; `method: null` omits the Method attribute. */
function subjectConfirmation(opts: {
  method: string | null;
  recipient?: string;
  notOnOrAfter?: string;
}): string {
  const method = opts.method === null ? '' : ` Method="${opts.method}"`;
  const recipient = opts.recipient ?? SP_ENTITY_ID;
  const notOnOrAfter = opts.notOnOrAfter ?? futureISO(10);
  return `<saml:SubjectConfirmation${method}><saml:SubjectConfirmationData Recipient="${recipient}" InResponseTo="_request" NotOnOrAfter="${notOnOrAfter}" /></saml:SubjectConfirmation>`;
}

function buildAssertionBody(opts: {
  issuer?: string;
  audience?: string;
  nameId?: string;
  attributes?: Record<string, string[]>;
  notBefore?: string;
  notOnOrAfter?: string;
  includeConditions?: boolean;
  /** Raw `<saml:SubjectConfirmation>` elements; default: one valid bearer confirmation. */
  subjectConfirmations?: string;
}): string {
  const issuer = opts.issuer ?? IDP_ENTITY_ID;
  const audience = opts.audience ?? SP_ENTITY_ID;
  const nameId = opts.nameId ?? 'user@example.com';
  const notBefore = opts.notBefore ?? pastISO(1);
  const notOnOrAfter = opts.notOnOrAfter ?? futureISO(10);
  const includeConditions = opts.includeConditions ?? true;
  const subjectConfirmations =
    opts.subjectConfirmations ??
    subjectConfirmation({ method: BEARER, notOnOrAfter: opts.notOnOrAfter });

  let attributeStatements = '';
  if (opts.attributes) {
    const attrXml = Object.entries(opts.attributes)
      .map(([name, values]) => {
        const valXml = values
          .map((v) => `<saml:AttributeValue>${v}</saml:AttributeValue>`)
          .join('');
        return `<saml:Attribute Name="${name}">${valXml}</saml:Attribute>`;
      })
      .join('');
    attributeStatements = `<saml:AttributeStatement>${attrXml}</saml:AttributeStatement>`;
  }

  const conditions = includeConditions
    ? `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">
<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction>
</saml:Conditions>`
    : '';

  return `<saml:Issuer>${issuer}</saml:Issuer>
${conditions}
<saml:Subject><saml:NameID>${nameId}</saml:NameID>${subjectConfirmations}</saml:Subject>
${attributeStatements}`;
}

function toBase64(xml: string): string {
  return Buffer.from(xml).toString('base64');
}

describe('createSamlAdapter', () => {
  const adapter = createSamlAdapter({
    allowUnsolicited: true,
    idpCertificate: certForAdapter,
    issuer: IDP_ENTITY_ID,
    audience: SP_ENTITY_ID,
  });

  describe('processSamlResponse', () => {
    it('validates a signed SAML response and extracts identity', () => {
      const xml = buildSamlResponse({
        nameId: 'user-42@example.com',
        attributes: {
          'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress': [
            'user-42@example.com',
          ],
          'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': ['admin', 'user'],
        },
      });

      const result = adapter.processSamlResponse(toBase64(xml));

      expect(result).not.toBeNull();
      expect(result?.nameId).toBe('user-42@example.com');
      expect(result?.roles).toEqual(['admin', 'user']);
      expect(result?.provider).toBe('saml');
    });

    it('rejects response with wrong issuer', () => {
      const xml = buildSamlResponse({ issuer: 'https://evil.example.com' });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });

    it('rejects response with wrong audience', () => {
      const xml = buildSamlResponse({ audience: 'https://other-app.example.com' });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });

    it('rejects unsigned responses', () => {
      const xml = buildSamlResponse({ skipSignature: true });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });

    it('rejects expired conditions', () => {
      const xml = buildSamlResponse({
        notBefore: pastISO(30),
        notOnOrAfter: pastISO(20),
      });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });

    it('extracts NameID as default userId', () => {
      const xml = buildSamlResponse({ nameId: 'default-user-id' });
      const result = adapter.processSamlResponse(toBase64(xml));
      expect(result?.userId).toBe('default-user-id');
      expect(result?.nameId).toBe('default-user-id');
    });

    it('prefers userId from attributes over NameID', () => {
      const xml = buildSamlResponse({
        nameId: 'nameid-value',
        attributes: {
          'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier': ['attr-user-id'],
        },
      });
      const result = adapter.processSamlResponse(toBase64(xml));
      expect(result?.userId).toBe('attr-user-id');
    });

    it('extracts tenantId from attributes', () => {
      const xml = buildSamlResponse({
        attributes: {
          'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/tenantid': ['tenant-abc'],
        },
      });
      const result = adapter.processSamlResponse(toBase64(xml));
      expect(result?.tenantId).toBe('tenant-abc');
    });

    it('returns null for invalid base64', () => {
      expect(adapter.processSamlResponse('not-valid-base64!!!')).toBeNull();
    });
  });

  describe('authenticate (Bearer mode)', () => {
    it('returns null for missing header', async () => {
      expect(await adapter.authenticate(undefined)).toBeNull();
    });

    it('returns null for non-Bearer header', async () => {
      expect(await adapter.authenticate('Basic abc123')).toBeNull();
    });

    it('validates a Bearer token containing base64-encoded SAML assertion', async () => {
      const xml = buildSamlResponse({ nameId: 'bearer-user' });
      const encoded = toBase64(xml);
      const result = await adapter.authenticate(`Bearer ${encoded}`);
      expect(result?.userId).toBe('bearer-user');
      expect(result?.provider).toBe('saml');
    });

    it('returns null for Bearer token without SAML content', async () => {
      const encoded = Buffer.from('not xml').toString('base64');
      expect(await adapter.authenticate(`Bearer ${encoded}`)).toBeNull();
    });
  });

  describe('signature wrapping and tampering', () => {
    it('rejects a wrapped forged assertion alongside a valid signed assertion', () => {
      const valid = buildSamlResponse({ nameId: 'legitimate-user' });
      const forgedBody = buildAssertionBody({
        nameId: 'attacker',
        attributes: {
          'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': ['admin'],
        },
      });
      const wrapped = valid.replace(
        '<samlp:Response',
        `<samlp:Response Destination="${SP_ENTITY_ID}" InResponseTo="_request" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">
<saml:Assertion ID="_forged" Version="2.0">${forgedBody}</saml:Assertion>`,
      );
      expect(adapter.processSamlResponse(toBase64(wrapped))).toBeNull();
    });

    it('rejects responses with two assertions', () => {
      const valid = buildSamlResponse({ nameId: 'user-1' });
      const duplicate = valid.replace(
        '</samlp:Response>',
        `<saml:Assertion ID="_second" Version="2.0">${buildAssertionBody({ nameId: 'user-2' })}</saml:Assertion></samlp:Response>`,
      );
      expect(adapter.processSamlResponse(toBase64(duplicate))).toBeNull();
    });

    it('rejects tampered assertion content after signing', () => {
      const valid = buildSamlResponse({ nameId: 'user-1' });
      const tampered = valid.replace(
        '<saml:NameID>user-1</saml:NameID>',
        '<saml:NameID>attacker</saml:NameID>',
      );
      expect(adapter.processSamlResponse(toBase64(tampered))).toBeNull();
    });

    it('rejects assertions missing Conditions', () => {
      const xml = buildSamlResponse({ nameId: 'user-1', includeConditions: false });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });

    it('rejects assertions signed with a non-IdP key (KeyInfo must not override pinned cert)', () => {
      const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const attackerCert = attacker.publicKey.export({ type: 'spki', format: 'pem' }) as string;
      const attackerPrivate = attacker.privateKey.export({
        type: 'pkcs1',
        format: 'pem',
      }) as string;
      const body = buildAssertionBody({
        nameId: 'attacker',
        attributes: {
          'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': ['admin'],
        },
      });
      const xml = signSamlResponseWithKey(body, {
        privateKeyPem: attackerPrivate,
        publicCertPem: attackerCert,
      });
      expect(adapter.processSamlResponse(toBase64(xml))).toBeNull();
    });
  });

  describe('custom attribute mapping', () => {
    it('maps attributes using custom configuration', () => {
      const customAdapter = createSamlAdapter({
        allowUnsolicited: true,
        idpCertificate: certForAdapter,
        issuer: IDP_ENTITY_ID,
        audience: SP_ENTITY_ID,
        attributeMapping: {
          userId: 'custom_user_id',
          roles: 'custom_roles',
          tenantId: 'custom_org',
        },
      });

      const xml = buildSamlResponse({
        attributes: {
          custom_user_id: ['custom-42'],
          custom_roles: ['editor'],
          custom_org: ['org-99'],
        },
      });

      const result = customAdapter.processSamlResponse(toBase64(xml));
      expect(result?.userId).toBe('custom-42');
      expect(result?.roles).toEqual(['editor']);
      expect(result?.tenantId).toBe('org-99');
    });
  });
});

it('requires request correlation by default and consumes assertions once', () => {
  const adapter = createSamlAdapter({
    idpCertificate: certForAdapter,
    issuer: IDP_ENTITY_ID,
    audience: SP_ENTITY_ID,
  });
  const encoded = toBase64(buildSamlResponse({}));
  expect(adapter.processSamlResponse(encoded)).toBeNull();
  expect(adapter.processSamlResponse(encoded, '_wrong')).toBeNull();
  expect(adapter.processSamlResponse(encoded, '_request')).not.toBeNull();
  expect(adapter.processSamlResponse(encoded, '_request')).toBeNull();
});

it('rejects malformed expiry and wrong recipient/destination', () => {
  for (const xml of [
    buildSamlResponse({ notOnOrAfter: 'invalid' }),
    buildSamlResponse({}).replace(
      'Destination="https://app.example.com"',
      'Destination="https://evil.example.com"',
    ),
  ]) {
    const adapter = createSamlAdapter({
      idpCertificate: certForAdapter,
      issuer: IDP_ENTITY_ID,
      audience: SP_ENTITY_ID,
    });
    expect(adapter.processSamlResponse(toBase64(xml), '_request')).toBeNull();
  }
});

describe('SubjectConfirmation method', () => {
  function adapterFor() {
    return createSamlAdapter({
      idpCertificate: certForAdapter,
      issuer: IDP_ENTITY_ID,
      audience: SP_ENTITY_ID,
    });
  }
  function signedWith(subjectConfirmations: string): string {
    return toBase64(signSamlResponse(buildAssertionBody({ subjectConfirmations })));
  }

  it('accepts a bearer confirmation with valid data', () => {
    const result = adapterFor().processSamlResponse(
      signedWith(subjectConfirmation({ method: BEARER })),
      '_request',
    );
    expect(result?.nameId).toBe('user@example.com');
  });

  it.each([
    ['a missing Method', null],
    ['holder-of-key', HOLDER_OF_KEY],
    ['sender-vouches', SENDER_VOUCHES],
    ['an arbitrary method', 'urn:example:cm:anything'],
    ['an empty Method', ''],
    ['a bearer-like method with whitespace', ` ${BEARER}`],
    ['a bearer-like method with a different case', BEARER.toUpperCase()],
  ])('rejects a confirmation with %s even when its data is valid', (_label, method) => {
    expect(
      adapterFor().processSamlResponse(signedWith(subjectConfirmation({ method })), '_request'),
    ).toBeNull();
  });

  it('accepts holder-of-key next to a valid bearer confirmation (bearer is used)', () => {
    const xml = signedWith(
      subjectConfirmation({ method: HOLDER_OF_KEY }) + subjectConfirmation({ method: BEARER }),
    );
    expect(adapterFor().processSamlResponse(xml, '_request')).not.toBeNull();
  });

  it('ignores valid non-bearer data when the bearer confirmation is invalid', () => {
    for (const confirmations of [
      // Bearer with the wrong recipient; holder-of-key with the right one.
      subjectConfirmation({ method: BEARER, recipient: 'https://evil.example.com' }) +
        subjectConfirmation({ method: HOLDER_OF_KEY }),
      // Bearer already expired; a Method-less confirmation still valid.
      subjectConfirmation({ method: BEARER, notOnOrAfter: pastISO(1) }) +
        subjectConfirmation({ method: null }),
    ]) {
      expect(adapterFor().processSamlResponse(signedWith(confirmations), '_request')).toBeNull();
    }
  });

  it('rejects a bearer confirmation without SubjectConfirmationData', () => {
    const xml = signedWith(`<saml:SubjectConfirmation Method="${BEARER}" />`);
    expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
  });

  it('rejects a Subject with no SubjectConfirmation', () => {
    expect(adapterFor().processSamlResponse(signedWith(''), '_request')).toBeNull();
  });

  it('rejects a bearer confirmation with two SubjectConfirmationData elements', () => {
    const data = `<saml:SubjectConfirmationData Recipient="${SP_ENTITY_ID}" InResponseTo="_request" NotOnOrAfter="${futureISO(10)}" />`;
    const xml = signedWith(
      `<saml:SubjectConfirmation Method="${BEARER}">${data}${data}</saml:SubjectConfirmation>`,
    );
    expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
  });

  it('fails closed when any bearer confirmation is malformed, even next to a valid one', () => {
    const malformed = `<saml:SubjectConfirmation Method="${BEARER}" />`;
    const xml = signedWith(subjectConfirmation({ method: BEARER }) + malformed);
    expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
  });

  it('accepts a second bearer confirmation when the first is for another recipient', () => {
    const xml = signedWith(
      subjectConfirmation({ method: BEARER, recipient: 'https://other.example.com' }) +
        subjectConfirmation({ method: BEARER }),
    );
    expect(adapterFor().processSamlResponse(xml, '_request')).not.toBeNull();
  });

  describe('anchored to the signed assertion', () => {
    /** Assertion body whose own Subject has only a holder-of-key confirmation. */
    function bodyWithExtra(extra: string): string {
      return (
        buildAssertionBody({
          subjectConfirmations: subjectConfirmation({ method: HOLDER_OF_KEY }),
        }) + extra
      );
    }
    const bearerSubject = `<saml:Subject><saml:NameID>attacker@example.com</saml:NameID>${subjectConfirmation({ method: BEARER })}</saml:Subject>`;

    it('rejects a bearer confirmation that only appears in a Subject inside Advice', () => {
      const xml = toBase64(
        signSamlResponse(bodyWithExtra(`<saml:Advice>${bearerSubject}</saml:Advice>`)),
      );
      expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
    });

    it('rejects a bearer confirmation that only appears in a nested assertion inside Advice', () => {
      const nested = `<saml:Advice><saml:Assertion ID="_nested" Version="2.0" IssueInstant="${new Date().toISOString()}"><saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>${bearerSubject}</saml:Assertion></saml:Advice>`;
      const xml = toBase64(signSamlResponse(bodyWithExtra(nested)));
      expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
    });

    it('rejects a bearer confirmation in a foreign wrapper element', () => {
      const wrapped = `<ext:Wrapper xmlns:ext="urn:example:ext">${bearerSubject}</ext:Wrapper>`;
      const xml = toBase64(signSamlResponse(bodyWithExtra(wrapped)));
      expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
    });

    it('reads NameID and attributes from the assertion, not from Advice', () => {
      const advice = `<saml:Advice><saml:Subject><saml:NameID>attacker@example.com</saml:NameID></saml:Subject><saml:AttributeStatement><saml:Attribute Name="role"><saml:AttributeValue>admin</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Advice>`;
      // Advice placed before the real Subject in document order.
      const body = buildAssertionBody({ nameId: 'user@example.com' }).replace(
        '<saml:Subject>',
        `${advice}<saml:Subject>`,
      );
      const result = adapterFor().processSamlResponse(toBase64(signSamlResponse(body)), '_request');
      expect(result?.nameId).toBe('user@example.com');
      expect(result?.attributes.role).toBeUndefined();
    });

    it('rejects an assertion with two Subject elements', () => {
      const xml = toBase64(
        signSamlResponse(
          buildAssertionBody({}) +
            `<saml:Subject><saml:NameID>x</saml:NameID>${subjectConfirmation({ method: BEARER })}</saml:Subject>`,
        ),
      );
      expect(adapterFor().processSamlResponse(xml, '_request')).toBeNull();
    });

    it('still accepts a valid assertion with an unrelated Advice element', () => {
      const xml = toBase64(
        signSamlResponse(
          buildAssertionBody({}) +
            '<saml:Advice><saml:AssertionIDRef>_x</saml:AssertionIDRef></saml:Advice>',
        ),
      );
      expect(adapterFor().processSamlResponse(xml, '_request')?.nameId).toBe('user@example.com');
    });
  });

  it('rejects a bearer confirmation whose InResponseTo does not match the request', () => {
    const xml = signedWith(subjectConfirmation({ method: BEARER }));
    expect(adapterFor().processSamlResponse(xml, '_other')).toBeNull();
  });
});

describe('real IdP-shaped assertions still pass the stricter checks (upgrade compatibility)', () => {
  const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';

  function adapterFor() {
    return createSamlAdapter({
      idpCertificate: certForAdapter,
      issuer: IDP_ENTITY_ID,
      audience: SP_ENTITY_ID,
    });
  }

  /** Sign the element with `ID=referenceId` in `xml`, inserting the signature where IdPs do. */
  function signXml(
    xml: string,
    referenceId: string,
    location: { reference: string; action: 'append' | 'after' | 'prepend' },
  ): string {
    const sig = new SignedXml({ privateKey: privateKeyPem, publicCert: certForAdapter });
    sig.signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
    sig.canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
    sig.addReference({
      xpath: `//*[@ID='${referenceId}']`,
      transforms: [
        'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
        'http://www.w3.org/2001/10/xml-exc-c14n#',
      ],
      digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
      uri: `#${referenceId}`,
    });
    sig.computeSignature(xml, { location });
    return sig.getSignedXml();
  }

  const now = () => new Date().toISOString();

  it('accepts an Azure AD / Entra-shaped response (default namespace, signature after Issuer)', () => {
    const id = `_${randomUUID()}`;
    const xml = `<samlp:Response ID="_r${randomUUID()}" Version="2.0" IssueInstant="${now()}" Destination="${SP_ENTITY_ID}" InResponseTo="_request" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"><Issuer xmlns="${ASSERTION_NS}">${IDP_ENTITY_ID}</Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status><Assertion ID="${id}" IssueInstant="${now()}" Version="2.0" xmlns="${ASSERTION_NS}"><Issuer>${IDP_ENTITY_ID}</Issuer><Subject><NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">ada@contoso.example</NameID><SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><SubjectConfirmationData InResponseTo="_request" NotOnOrAfter="${futureISO(5)}" Recipient="${SP_ENTITY_ID}"/></SubjectConfirmation></Subject><Conditions NotBefore="${pastISO(1)}" NotOnOrAfter="${futureISO(60)}"><AudienceRestriction><Audience>${SP_ENTITY_ID}</Audience></AudienceRestriction></Conditions><AttributeStatement><Attribute Name="http://schemas.microsoft.com/identity/claims/tenantid"><AttributeValue>tenant-1</AttributeValue></Attribute><Attribute Name="http://schemas.microsoft.com/ws/2008/06/identity/claims/role"><AttributeValue>admin</AttributeValue><AttributeValue>user</AttributeValue></Attribute></AttributeStatement><AuthnStatement AuthnInstant="${now()}" SessionIndex="_s"><AuthnContext><AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</AuthnContextClassRef></AuthnContext></AuthnStatement></Assertion></samlp:Response>`;
    const signed = signXml(xml, id, {
      reference: `//*[@ID='${id}']/*[local-name()='Issuer']`,
      action: 'after',
    });
    const result = adapterFor().processSamlResponse(toBase64(signed), '_request');
    expect(result).not.toBeNull();
    expect(result?.nameId).toBe('ada@contoso.example');
    expect(result?.roles).toEqual(['admin', 'user']);
  });

  it('accepts an Okta-shaped response (saml2 prefix, signed assertion, several statements)', () => {
    const id = `id${randomUUID().replace(/-/g, '')}`;
    const xml = `<saml2p:Response Destination="${SP_ENTITY_ID}" ID="id${randomUUID().replace(/-/g, '')}" InResponseTo="_request" IssueInstant="${now()}" Version="2.0" xmlns:saml2p="urn:oasis:names:tc:SAML:2.0:protocol"><saml2:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity" xmlns:saml2="${ASSERTION_NS}">${IDP_ENTITY_ID}</saml2:Issuer><saml2p:Status><saml2p:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></saml2p:Status><saml2:Assertion ID="${id}" IssueInstant="${now()}" Version="2.0" xmlns:saml2="${ASSERTION_NS}" xmlns:xs="http://www.w3.org/2001/XMLSchema"><saml2:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">${IDP_ENTITY_ID}</saml2:Issuer><saml2:Subject><saml2:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">okta-user@example.com</saml2:NameID><saml2:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml2:SubjectConfirmationData InResponseTo="_request" NotOnOrAfter="${futureISO(5)}" Recipient="${SP_ENTITY_ID}"/></saml2:SubjectConfirmation></saml2:Subject><saml2:Conditions NotBefore="${pastISO(1)}" NotOnOrAfter="${futureISO(5)}"><saml2:AudienceRestriction><saml2:Audience>${SP_ENTITY_ID}</saml2:Audience></saml2:AudienceRestriction></saml2:Conditions><saml2:AuthnStatement AuthnInstant="${now()}" SessionIndex="id1"><saml2:AuthnContext><saml2:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml2:AuthnContextClassRef></saml2:AuthnContext></saml2:AuthnStatement><saml2:AttributeStatement><saml2:Attribute Name="tenantId" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:unspecified"><saml2:AttributeValue xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">t-okta</saml2:AttributeValue></saml2:Attribute></saml2:AttributeStatement><saml2:AttributeStatement><saml2:Attribute Name="http://schemas.microsoft.com/ws/2008/06/identity/claims/role"><saml2:AttributeValue xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">editor</saml2:AttributeValue></saml2:Attribute></saml2:AttributeStatement></saml2:Assertion></saml2p:Response>`;
    const signed = signXml(xml, id, {
      reference: `//*[@ID='${id}']/*[local-name()='Issuer']`,
      action: 'after',
    });
    const result = adapterFor().processSamlResponse(toBase64(signed), '_request');
    expect(result).not.toBeNull();
    expect(result?.nameId).toBe('okta-user@example.com');
    // Attributes from every AttributeStatement of the assertion are still read.
    expect(result?.roles).toEqual(['editor']);
  });

  it('accepts a Google-shaped response signed at the Response level (assertion unsigned)', () => {
    const responseId = `_${randomUUID()}`;
    const xml = `<saml2p:Response xmlns:saml2p="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${SP_ENTITY_ID}" ID="${responseId}" InResponseTo="_request" IssueInstant="${now()}" Version="2.0"><saml2:Issuer xmlns:saml2="${ASSERTION_NS}">${IDP_ENTITY_ID}</saml2:Issuer><saml2p:Status><saml2p:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></saml2p:Status><saml2:Assertion xmlns:saml2="${ASSERTION_NS}" ID="_a${randomUUID()}" IssueInstant="${now()}" Version="2.0"><saml2:Issuer>${IDP_ENTITY_ID}</saml2:Issuer><saml2:Subject><saml2:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">g@example.com</saml2:NameID><saml2:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml2:SubjectConfirmationData InResponseTo="_request" NotOnOrAfter="${futureISO(5)}" Recipient="${SP_ENTITY_ID}"/></saml2:SubjectConfirmation></saml2:Subject><saml2:Conditions NotBefore="${pastISO(1)}" NotOnOrAfter="${futureISO(5)}"><saml2:AudienceRestriction><saml2:Audience>${SP_ENTITY_ID}</saml2:Audience></saml2:AudienceRestriction></saml2:Conditions><saml2:AuthnStatement AuthnInstant="${now()}" SessionIndex="_s"><saml2:AuthnContext><saml2:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:unspecified</saml2:AuthnContextClassRef></saml2:AuthnContext></saml2:AuthnStatement></saml2:Assertion></saml2p:Response>`;
    const signed = signXml(xml, responseId, {
      reference: `//*[@ID='${responseId}']/*[local-name()='Issuer']`,
      action: 'after',
    });
    const result = adapterFor().processSamlResponse(toBase64(signed), '_request');
    expect(result).not.toBeNull();
    expect(result?.nameId).toBe('g@example.com');
  });
});

describe('replay protection and namespace isolation regressions', () => {
  it('rejects replay before expiry and accepts reused assertion ID after expiry even before periodic sweep', () => {
    const baseTime = Date.now();
    let now = baseTime;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const adapter = createSamlAdapter({
        idpCertificate: certForAdapter,
        issuer: IDP_ENTITY_ID,
        audience: SP_ENTITY_ID,
      });

      // Consume assertion X expiring at baseTime + 1_000ms and assertion A expiring at baseTime + 2_000ms
      const xmlX = signSamlResponse(
        buildAssertionBody({
          notBefore: new Date(baseTime - 60_000).toISOString(),
          notOnOrAfter: new Date(baseTime + 1_000).toISOString(),
        }),
        '_id_x',
      );
      const xmlA1 = signSamlResponse(
        buildAssertionBody({
          nameId: 'first@example.com',
          notBefore: new Date(baseTime - 60_000).toISOString(),
          notOnOrAfter: new Date(baseTime + 2_000).toISOString(),
        }),
        '_id_reusable',
      );
      expect(adapter.processSamlResponse(toBase64(xmlX), '_request')).not.toBeNull();
      expect(adapter.processSamlResponse(toBase64(xmlA1), '_request')?.nameId).toBe(
        'first@example.com',
      );

      // Replay of A before expiry MUST reject
      now = baseTime + 500;
      expect(adapter.processSamlResponse(toBase64(xmlA1), '_request')).toBeNull();

      // Advance past X's expiry so first sweep runs and records lastSweep = baseTime + 1_500
      now = baseTime + 1_500;
      const xmlY = signSamlResponse(
        buildAssertionBody({
          notBefore: new Date(baseTime - 60_000).toISOString(),
          notOnOrAfter: new Date(baseTime + 60_000).toISOString(),
        }),
        '_id_y',
      );
      expect(adapter.processSamlResponse(toBase64(xmlY), '_request')).not.toBeNull();

      // Advance to baseTime + 2_500: A is expired, but only 1_000ms elapsed since lastSweep (< 10_000ms)
      now = baseTime + 2_500;
      const xmlA2 = signSamlResponse(
        buildAssertionBody({
          nameId: 'second@example.com',
          notBefore: new Date(baseTime - 60_000).toISOString(),
          notOnOrAfter: new Date(baseTime + 60_000).toISOString(),
        }),
        '_id_reusable',
      );
      expect(adapter.processSamlResponse(toBase64(xmlA2), '_request')?.nameId).toBe(
        'second@example.com',
      );

      // Replay of the newly-issued A2 before its new expiry MUST reject
      now = baseTime + 3_000;
      expect(adapter.processSamlResponse(toBase64(xmlA2), '_request')).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects XML namespace spoofing in Issuer, Conditions, and Subject', () => {
    const adapter = createSamlAdapter({
      idpCertificate: certForAdapter,
      issuer: IDP_ENTITY_ID,
      audience: SP_ENTITY_ID,
    });

    const spoofedIssuer = buildAssertionBody({}).replace(
      `<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
      `<evil:Issuer xmlns:evil="urn:evil:ns">${IDP_ENTITY_ID}</evil:Issuer>`,
    );
    expect(
      adapter.processSamlResponse(toBase64(signSamlResponse(spoofedIssuer)), '_request'),
    ).toBeNull();

    const spoofedConditions = buildAssertionBody({}).replace(
      /<saml:Conditions([\s\S]*?)<\/saml:Conditions>/,
      `<evil:Conditions xmlns:evil="urn:evil:ns"$1</evil:Conditions>`,
    );
    expect(
      adapter.processSamlResponse(toBase64(signSamlResponse(spoofedConditions)), '_request'),
    ).toBeNull();

    const spoofedSubject = buildAssertionBody({}).replace(
      /<saml:Subject>([\s\S]*?)<\/saml:Subject>/,
      `<evil:Subject xmlns:evil="urn:evil:ns">$1</evil:Subject>`,
    );
    expect(
      adapter.processSamlResponse(toBase64(signSamlResponse(spoofedSubject)), '_request'),
    ).toBeNull();

    // Unprefixed Issuer with no default SAML namespace must also be rejected
    const noNsIssuer = buildAssertionBody({}).replace(
      `<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>`,
      `<Issuer>${IDP_ENTITY_ID}</Issuer>`,
    );
    expect(
      adapter.processSamlResponse(toBase64(signSamlResponse(noNsIssuer)), '_request'),
    ).toBeNull();
  });

  it('ignores spoofed AttributeStatement in a foreign namespace while extracting valid SAML attributes', () => {
    const adapter = createSamlAdapter({
      idpCertificate: certForAdapter,
      issuer: IDP_ENTITY_ID,
      audience: SP_ENTITY_ID,
    });
    const body =
      buildAssertionBody({
        attributes: {
          'http://schemas.microsoft.com/ws/2008/06/identity/claims/role': ['viewer'],
        },
      }) +
      `<evil:AttributeStatement xmlns:evil="urn:evil:ns"><evil:Attribute Name="http://schemas.microsoft.com/ws/2008/06/identity/claims/role"><evil:AttributeValue>superadmin</evil:AttributeValue></evil:Attribute></evil:AttributeStatement>`;
    const result = adapter.processSamlResponse(toBase64(signSamlResponse(body)), '_request');
    expect(result).not.toBeNull();
    expect(result?.roles).toEqual(['viewer']);
  });

  it('rejects new assertions at the 10,000-entry replay cap and sweeps expired entries at cap to free capacity', () => {
    const baseTime = Date.now();
    let now = baseTime;
    let currentXml = '';
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const loadSigSpy = vi.spyOn(SignedXml.prototype, 'loadSignature').mockImplementation(() => {});
    const checkSigSpy = vi
      .spyOn(SignedXml.prototype, 'checkSignature')
      .mockImplementation((() => true) as unknown as typeof SignedXml.prototype.checkSignature);
    const signedRefsSpy = vi
      .spyOn(SignedXml.prototype, 'getSignedReferences')
      .mockImplementation(() => [currentXml]);
    try {
      const adapter = createSamlAdapter({
        idpCertificate: certForAdapter,
        issuer: IDP_ENTITY_ID,
        audience: SP_ENTITY_ID,
      });

      const notBefore = new Date(baseTime - 60_000).toISOString();
      const buildUnsignedStubXml = (id: string, notOnOrAfterMs: number): string => {
        const notOnOrAfter = new Date(notOnOrAfterMs).toISOString();
        return `<samlp:Response Destination="${SP_ENTITY_ID}" InResponseTo="_request" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"><saml:Assertion ID="${id}" Version="2.0"><saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer><saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}"><saml:AudienceRestriction><saml:Audience>${SP_ENTITY_ID}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:Subject><saml:NameID>user@example.com</saml:NameID><saml:SubjectConfirmation Method="${BEARER}"><saml:SubjectConfirmationData Recipient="${SP_ENTITY_ID}" InResponseTo="_request" NotOnOrAfter="${notOnOrAfter}" /></saml:SubjectConfirmation></saml:Subject><ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"/></saml:Assertion></samlp:Response>`;
      };

      const submit = (id: string, notOnOrAfterMs: number) => {
        currentXml = buildUnsignedStubXml(id, notOnOrAfterMs);
        return adapter.processSamlResponse(toBase64(currentXml), '_request');
      };

      // Fill replay map to the 10,000-entry cap:
      // entry 0 expires at +1s, entry 1 at +2s, entries 2..9999 at +60s.
      expect(submit('_cap_0', baseTime + 1_000)).not.toBeNull();
      expect(submit('_cap_1', baseTime + 2_000)).not.toBeNull();
      for (let i = 2; i < 10_000; i++) {
        expect(submit(`_cap_${i}`, baseTime + 60_000)).not.toBeNull();
      }

      // At cap with zero expired entries: new assertion MUST be rejected.
      now = baseTime + 500;
      expect(submit('_cap_overflow_1', baseTime + 60_000)).toBeNull();

      // Advance past entry 0's expiry: sweep runs at cap, frees 1 slot, accepts 1 assertion, then rejects again.
      now = baseTime + 1_500;
      expect(submit('_cap_after_sweep_1', baseTime + 60_000)).not.toBeNull();
      expect(submit('_cap_overflow_2', baseTime + 60_000)).toBeNull();

      // Advance past entry 1's expiry (only 1s since last sweep, < 10s periodic interval):
      // cap pressure forces an immediate sweep and frees 1 slot.
      now = baseTime + 2_500;
      expect(submit('_cap_after_sweep_2', baseTime + 60_000)).not.toBeNull();
      expect(submit('_cap_overflow_3', baseTime + 60_000)).toBeNull();
    } finally {
      signedRefsSpy.mockRestore();
      checkSigSpy.mockRestore();
      loadSigSpy.mockRestore();
      clock.mockRestore();
    }
  }, 30_000);
});
