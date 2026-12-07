import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';

export interface PasskeyCredential {
  readonly credentialId: string;
  readonly publicKeySpki: string;
  readonly algorithm: -7 | -257;
  readonly counter: number;
  readonly label?: string;
  readonly createdAt: string;
}

export interface WebAuthnChallengePayload {
  readonly challenge: string;
  readonly rpId: string;
  readonly origin: string;
  readonly kind: 'login' | 'register';
  readonly username?: string;
  readonly exp: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;

const signPayload = (encoded: string, secret: string): string =>
  createHmac('sha256', secret).update(encoded).digest('base64url');

/** Issues a stateless, HMAC-signed WebAuthn challenge bound to RP ID, origin, and expiry. */
export const createWebAuthnChallenge = (
  options: {
    readonly rpId: string;
    readonly origin: string;
    readonly kind: 'login' | 'register';
    readonly username?: string;
  },
  secret: string,
  nowMs: number,
): { readonly challenge: string; readonly token: string } => {
  const challenge = randomBytes(32).toString('base64url');
  const payload: WebAuthnChallengePayload = {
    challenge,
    rpId: options.rpId,
    origin: options.origin,
    kind: options.kind,
    ...(options.username === undefined ? {} : { username: options.username }),
    exp: nowMs + CHALLENGE_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { challenge, token: `${encoded}.${signPayload(encoded, secret)}` };
};

export const verifyWebAuthnChallenge = (
  token: string,
  expectedKind: 'login' | 'register',
  expectedRpId: string,
  expectedOrigin: string,
  secret: string,
  nowMs: number,
): WebAuthnChallengePayload | undefined => {
  const [encoded, signature, ...rest] = token.split('.');
  if (rest.length > 0 || encoded === undefined || signature === undefined) {
    return undefined;
  }
  const actual = Buffer.from(signPayload(encoded, secret));
  const expected = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return undefined;
  }
  let payload: WebAuthnChallengePayload;
  try {
    payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    ) as WebAuthnChallengePayload;
  } catch {
    return undefined;
  }
  if (
    payload.kind !== expectedKind ||
    payload.rpId !== expectedRpId ||
    payload.origin !== expectedOrigin ||
    payload.exp <= nowMs
  ) {
    return undefined;
  }
  return payload;
};

interface CborDecodeResult {
  readonly value: unknown;
  readonly nextOffset: number;
}

const readUint = (bytes: Uint8Array, offset: number, additional: number): [number, number] => {
  if (additional < 24) {
    return [additional, offset];
  }
  if (additional === 24 && offset + 1 <= bytes.length) {
    return [bytes[offset] ?? 0, offset + 1];
  }
  if (additional === 25 && offset + 2 <= bytes.length) {
    return [((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0), offset + 2];
  }
  if (additional === 26 && offset + 4 <= bytes.length) {
    const val =
      (((bytes[offset] ?? 0) << 24) |
        ((bytes[offset + 1] ?? 0) << 16) |
        ((bytes[offset + 2] ?? 0) << 8) |
        (bytes[offset + 3] ?? 0)) >>>
      0;
    return [val, offset + 4];
  }
  throw new Error('Unsupported CBOR integer length');
};

/** Minimal deterministic CBOR decoder covering COSE public key maps (ints, bytes, strings, maps). */
export const decodeCbor = (bytes: Uint8Array, offset = 0): CborDecodeResult => {
  if (offset >= bytes.length) {
    throw new Error('Unexpected end of CBOR input');
  }
  const head = bytes[offset] ?? 0;
  const major = head >> 5;
  const additional = head & 0x1f;
  const [arg, start] = readUint(bytes, offset + 1, additional);

  if (major === 0) {
    return { value: arg, nextOffset: start };
  }
  if (major === 1) {
    return { value: -1 - arg, nextOffset: start };
  }
  if (major === 2) {
    const end = start + arg;
    if (end > bytes.length) throw new Error('CBOR byte string out of bounds');
    return { value: bytes.subarray(start, end), nextOffset: end };
  }
  if (major === 3) {
    const end = start + arg;
    if (end > bytes.length) throw new Error('CBOR text string out of bounds');
    return {
      value: Buffer.from(bytes.subarray(start, end)).toString('utf8'),
      nextOffset: end,
    };
  }
  if (major === 4) {
    const array: unknown[] = [];
    let cursor = start;
    for (let index = 0; index < arg; index += 1) {
      const item = decodeCbor(bytes, cursor);
      array.push(item.value);
      cursor = item.nextOffset;
    }
    return { value: array, nextOffset: cursor };
  }
  if (major === 5) {
    const map = new Map<unknown, unknown>();
    let cursor = start;
    for (let index = 0; index < arg; index += 1) {
      const key = decodeCbor(bytes, cursor);
      const val = decodeCbor(bytes, key.nextOffset);
      map.set(key.value, val.value);
      cursor = val.nextOffset;
    }
    return { value: map, nextOffset: cursor };
  }
  if (major === 7) {
    if (additional === 20) return { value: false, nextOffset: start };
    if (additional === 21) return { value: true, nextOffset: start };
    if (additional === 22) return { value: null, nextOffset: start };
    if (additional === 23) return { value: undefined, nextOffset: start };
    return { value: undefined, nextOffset: start };
  }
  throw new Error(`Unsupported CBOR major type ${String(major)}`);
};

const coseToSpki = (coseBytes: Uint8Array): { readonly spki: string; readonly alg: -7 | -257 } => {
  const rawDecoded = decodeCbor(coseBytes).value;
  if (!(rawDecoded instanceof Map)) {
    throw new Error('COSE key must be a CBOR map');
  }
  const decoded = rawDecoded as Map<unknown, unknown>;
  const kty = decoded.get(1);
  const alg = decoded.get(3);
  if (kty === 2 && alg === -7 && decoded.get(-1) === 1) {
    const x = decoded.get(-2);
    const y = decoded.get(-3);
    if (
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.length !== 32 ||
      y.length !== 32
    ) {
      throw new Error('Invalid EC2 P-256 COSE key coordinates');
    }
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: Buffer.from(x).toString('base64url'),
        y: Buffer.from(y).toString('base64url'),
      },
      format: 'jwk',
    });
    return { spki: key.export({ type: 'spki', format: 'der' }).toString('base64'), alg: -7 };
  }
  if (kty === 3 && alg === -257) {
    const n = decoded.get(-1);
    const e = decoded.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new Error('Invalid RSA COSE key');
    }
    const key = createPublicKey({
      key: {
        kty: 'RSA',
        n: Buffer.from(n).toString('base64url'),
        e: Buffer.from(e).toString('base64url'),
      },
      format: 'jwk',
    });
    return { spki: key.export({ type: 'spki', format: 'der' }).toString('base64'), alg: -257 };
  }
  throw new Error('Unsupported passkey algorithm');
};

interface ClientData {
  readonly type?: string;
  readonly challenge?: string;
  readonly origin?: string;
  readonly crossOrigin?: boolean;
}

const verifyClientData = (
  clientDataJsonB64: string,
  expectedType: 'webauthn.create' | 'webauthn.get',
  expectedChallenge: string,
  expectedOrigin: string,
): Buffer => {
  const raw = Buffer.from(clientDataJsonB64, 'base64url');
  const parsed = JSON.parse(raw.toString('utf8')) as ClientData;
  if (
    parsed.type !== expectedType ||
    parsed.challenge !== expectedChallenge ||
    parsed.origin !== expectedOrigin ||
    parsed.crossOrigin === true
  ) {
    throw new Error('Client data verification failed');
  }
  return createHash('sha256').update(raw).digest();
};

const verifyAuthDataHeader = (
  authData: Buffer,
  expectedRpId: string,
): { flags: number; counter: number } => {
  if (authData.length < 37) {
    throw new Error('Authenticator data is too short');
  }
  const expectedRpHash = createHash('sha256').update(expectedRpId).digest();
  if (!timingSafeEqual(authData.subarray(0, 32), expectedRpHash)) {
    throw new Error('RP ID hash mismatch');
  }
  const flags = authData[32] ?? 0;
  if ((flags & 0x01) === 0) {
    throw new Error('User presence flag missing');
  }
  const counter = authData.readUInt32BE(33);
  return { flags, counter };
};

/** Parses authenticatorData from registration (or attestationObject) into a stored PasskeyCredential. */
export const parseRegisteredPasskey = (input: {
  readonly clientDataJSON: string;
  readonly attestationObject?: string;
  readonly authenticatorData?: string;
  readonly expectedChallenge: string;
  readonly expectedOrigin: string;
  readonly expectedRpId: string;
  readonly label?: string;
  readonly nowIso: string;
}): PasskeyCredential => {
  verifyClientData(
    input.clientDataJSON,
    'webauthn.create',
    input.expectedChallenge,
    input.expectedOrigin,
  );
  let authData: Buffer;
  if (input.attestationObject !== undefined) {
    const attObj = decodeCbor(Buffer.from(input.attestationObject, 'base64url')).value;
    if (!(attObj instanceof Map) || !(attObj.get('authData') instanceof Uint8Array)) {
      throw new Error('Invalid attestationObject');
    }
    authData = Buffer.from(attObj.get('authData') as Uint8Array);
  } else if (input.authenticatorData !== undefined) {
    authData = Buffer.from(input.authenticatorData, 'base64url');
  } else {
    throw new Error('Missing authenticatorData or attestationObject');
  }
  const { flags, counter } = verifyAuthDataHeader(authData, input.expectedRpId);
  if ((flags & 0x40) === 0 || authData.length < 55) {
    throw new Error('Attested credential data missing');
  }
  const idLen = authData.readUInt16BE(53);
  const idStart = 55;
  const idEnd = idStart + idLen;
  if (idLen === 0 || idEnd >= authData.length) {
    throw new Error('Invalid credential ID length');
  }
  const credentialId = authData.subarray(idStart, idEnd).toString('base64url');
  const { spki, alg } = coseToSpki(authData.subarray(idEnd));
  return {
    credentialId,
    publicKeySpki: spki,
    algorithm: alg,
    counter,
    ...(input.label === undefined || input.label === '' ? {} : { label: input.label }),
    createdAt: input.nowIso,
  };
};

/** Verifies a WebAuthn assertion (navigator.credentials.get) against a stored PasskeyCredential. */
export const verifyPasskeyAssertion = (input: {
  readonly credential: PasskeyCredential;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly expectedChallenge: string;
  readonly expectedOrigin: string;
  readonly expectedRpId: string;
}): { readonly valid: boolean; readonly nextCounter: number } => {
  const clientDataHash = verifyClientData(
    input.clientDataJSON,
    'webauthn.get',
    input.expectedChallenge,
    input.expectedOrigin,
  );
  const authData = Buffer.from(input.authenticatorData, 'base64url');
  const { counter } = verifyAuthDataHeader(authData, input.expectedRpId);
  if (input.credential.counter > 0 && counter <= input.credential.counter) {
    return { valid: false, nextCounter: counter };
  }
  const signedData = Buffer.concat([authData, clientDataHash]);
  const publicKey = createPublicKey({
    key: Buffer.from(input.credential.publicKeySpki, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const ok = verifySignature(
    'sha256',
    signedData,
    publicKey,
    Buffer.from(input.signature, 'base64url'),
  );
  return { valid: ok, nextCounter: counter };
};
