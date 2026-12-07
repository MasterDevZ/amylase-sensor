import { generateKeyPairSync, sign } from 'node:crypto';
import { AuthService } from '../../../src/auth/auth-service';
import { ScryptPasswordHasher } from '../../../src/auth/password-hasher';
import { validatePassword } from '../../../src/auth/password-policy';
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../../../src/auth/secret-box';
import { readSecretsManagerValue } from '../../../src/platform/secrets-manager';
import {
  expiredSessionCookie,
  HOST_SESSION_COOKIE,
  parseCookies,
  parseSessionCookie,
  parseToken,
  SESSION_COOKIE,
  sessionCookie,
} from '../../../src/auth/session-token';
import {
  buildTotpUri,
  computeTotpCode,
  generateTotpSecret,
  verifyTotpCode,
} from '../../../src/auth/totp';
import { normalizeUsername } from '../../../src/auth/users';
import {
  createWebAuthnChallenge,
  decodeCbor,
  parseRegisteredPasskey,
  verifyWebAuthnChallenge,
} from '../../../src/auth/webauthn';
import {
  InMemorySessions,
  InMemoryUsers,
  plainHasher,
  sequentialIds,
  TestClock,
} from '../support/fakes';

const SETTINGS = {
  sessionMinutes: 60,
  maxFailedAttempts: 5,
  maxDelaySeconds: 300,
  allowedUsernames: new Set(['researcher']),
};

const CONTEXT = { timeZone: 'Asia/Kolkata', userAgent: 'Safari' };

const setup = (allowed: ReadonlySet<string> = SETTINGS.allowedUsernames) => {
  const users = new InMemoryUsers();
  const sessions = new InMemorySessions();
  const clock = new TestClock();
  users.add({
    username: 'researcher',
    passwordHash: 'hash:CorrectHorse!99',
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  const auth = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), {
    ...SETTINGS,
    allowedUsernames: allowed,
  });
  return { users, sessions, clock, auth };
};

const cookieFor = (token: string, name = SESSION_COOKIE): string => `other=1; ${name}=${token}`;

describe('AuthService', () => {
  it('starts a 60-minute session with TTL and stores only a hash of the cookie secret', async () => {
    const { auth, sessions, users } = setup();

    const result = await auth.login(' Researcher', 'CorrectHorse!99', CONTEXT);

    expect(result.outcome).toBe('success');
    if (result.outcome !== 'success') return;
    const stored = sessions.sessions.get(result.session.sessionId);
    expect(stored?.expiresAt).toBe('2026-11-02T11:00:00.000Z');
    expect(stored?.ttl).toBeGreaterThan(0);
    expect(stored?.timeZone).toBe('Asia/Kolkata');
    expect(result.token).toContain(result.session.sessionId);
    expect(stored?.secretHash).not.toBe(result.token.split('.')[1]);
    expect(users.users.get('researcher')?.lastSessionId).toBe(result.session.sessionId);
    expect(await auth.authenticate(cookieFor(result.token))).toEqual(stored);
  });

  it('closes the previous active session and links each new session to it', async () => {
    const { auth, sessions } = setup();
    const first = await auth.login('researcher', 'CorrectHorse!99', CONTEXT);
    const second = await auth.login('researcher', 'CorrectHorse!99', CONTEXT);

    expect(
      first.outcome === 'success' &&
        second.outcome === 'success' &&
        second.session.previousSessionId === first.session.sessionId,
    ).toBe(true);
    if (first.outcome !== 'success') return;
    expect(sessions.sessions.get(first.session.sessionId)?.status).toBe('finished');
    expect(await auth.authenticate(cookieFor(first.token))).toBeUndefined();
  });

  it('rejects wrong passwords and unknown users with the same timing behavior', async () => {
    const { auth } = setup();
    const verify = jest.spyOn(plainHasher, 'verify');

    expect(await auth.login('researcher', 'wrong', CONTEXT)).toEqual({
      outcome: 'invalid',
      knownUser: true,
    });
    expect(await auth.login('nobody', 'wrong', CONTEXT)).toEqual({
      outcome: 'invalid',
      knownUser: false,
    });
    expect(verify).toHaveBeenCalledTimes(2);
    verify.mockRestore();
  });

  it('requires TOTP setup for password login when requireMfa is enabled', async () => {
    const users = new InMemoryUsers();
    const sessions = new InMemorySessions();
    const clock = new TestClock();
    users.add({
      username: 'researcher',
      passwordHash: 'hash:CorrectHorse!99',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    const auth = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), {
      ...SETTINGS,
      requireMfa: true,
    });

    expect(await auth.login('researcher', 'CorrectHorse!99', CONTEXT)).toEqual({
      outcome: 'mfa-setup-required',
      knownUser: true,
    });
  });

  it('refuses disabled, expired, un-enabled, or non-allowlisted users', async () => {
    const { auth, users, sessions, clock } = setup(new Set());
    users.add({
      username: 'disabled-user',
      passwordHash: 'hash:CorrectHorse!99',
      createdAt: '2026-11-01T00:00:00.000Z',
      disabled: true,
    });
    users.users.set('unenabled-user', {
      username: 'unenabled-user',
      passwordHash: 'hash:CorrectHorse!99',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    users.add({
      username: 'expired-user',
      passwordHash: 'hash:CorrectHorse!99',
      createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-02T09:00:00.000Z',
    });

    expect((await auth.login('disabled-user', 'CorrectHorse!99', CONTEXT)).outcome).toBe('invalid');
    expect((await auth.login('unenabled-user', 'CorrectHorse!99', CONTEXT)).outcome).toBe(
      'invalid',
    );
    expect((await auth.login('expired-user', 'CorrectHorse!99', CONTEXT)).outcome).toBe('invalid');

    const signedIn = await auth.login('researcher', 'CorrectHorse!99', CONTEXT);
    if (signedIn.outcome !== 'success') throw new Error('login failed');
    const narrower = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), {
      ...SETTINGS,
      allowedUsernames: new Set(['someone-else']),
    });
    expect(await narrower.authenticate(cookieFor(signedIn.token))).toBeUndefined();
  });

  it('uses progressive delays instead of a 15-minute hard lock, and lets trusted devices skip delays', async () => {
    const { auth, clock } = setup();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await auth.login('researcher', 'wrong', CONTEXT)).outcome).toBe('invalid');
    }

    const delayed = await auth.login('researcher', 'wrong', CONTEXT);
    expect(delayed).toEqual({
      outcome: 'locked',
      retryAfterSeconds: 5,
      retryAfterMinutes: 1,
      knownUser: true,
    });
    expect((await auth.login('researcher', 'CorrectHorse!99', CONTEXT)).outcome).toBe('locked');

    // Trusted device skips account delay and succeeds immediately.
    expect(
      (await auth.login('researcher', 'CorrectHorse!99', { ...CONTEXT, trustedDevice: true }))
        .outcome,
    ).toBe('success');

    // Or waiting out the brief 5s delay lets a normal device sign in.
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await auth.login('researcher', 'wrong', CONTEXT);
    }
    expect((await auth.login('researcher', 'wrong', CONTEXT)).outcome).toBe('locked');
    clock.advanceSeconds(6);
    expect((await auth.login('researcher', 'CorrectHorse!99', CONTEXT)).outcome).toBe('success');
  });

  it('records attempts atomically before verifying so parallel guesses cannot get extra attempts', async () => {
    const { auth } = setup();
    const verify = jest.spyOn(plainHasher, 'verify');

    const results = await Promise.all(
      Array.from({ length: 12 }, () => auth.login('researcher', 'wrong', CONTEXT)),
    );

    expect(results.filter((result) => result.outcome === 'locked')).toHaveLength(7);
    expect(verify).toHaveBeenCalledTimes(5);
    verify.mockRestore();
  });

  it('invalidates existing sessions when passwordChangedAt is newer than session startedAt', async () => {
    const { auth, users, clock } = setup();
    const result = await auth.login('researcher', 'CorrectHorse!99', CONTEXT);
    if (result.outcome !== 'success') throw new Error('login failed');

    clock.advanceMinutes(5);
    const existing = users.users.get('researcher');
    if (existing !== undefined) {
      users.users.set('researcher', { ...existing, passwordChangedAt: clock.now().toISOString() });
    }

    expect(await auth.authenticate(cookieFor(result.token))).toBeUndefined();
  });

  it('enforces TOTP MFA when configured and blocks code replay in the same time step', async () => {
    const { auth, users, clock } = setup();
    const secret = generateTotpSecret();
    const existing = users.users.get('researcher');
    if (existing !== undefined) {
      users.users.set('researcher', { ...existing, totpSecret: secret });
    }

    expect(await auth.login('researcher', 'CorrectHorse!99', CONTEXT)).toEqual({
      outcome: 'mfa-required',
      knownUser: true,
    });
    expect(await auth.login('researcher', 'CorrectHorse!99', CONTEXT, '000000')).toEqual({
      outcome: 'invalid',
      knownUser: true,
    });

    const step = Math.floor(clock.now().getTime() / 1000 / 30);
    const code = computeTotpCode(secret, step);
    const ok = await auth.login('researcher', 'CorrectHorse!99', CONTEXT, code);
    expect(ok.outcome).toBe('success');

    // Replay of the same code in the same 30s window is refused.
    expect((await auth.login('researcher', 'CorrectHorse!99', CONTEXT, code)).outcome).toBe(
      'invalid',
    );
  });

  it('registers and verifies WebAuthn passkeys bound to origin and RP ID', async () => {
    const { auth, users, clock } = setup();
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const credentialId = Buffer.from('cred-1').toString('base64url');
    await users.addPasskey('researcher', {
      credentialId,
      publicKeySpki: spki,
      algorithm: -7,
      counter: 1,
      createdAt: clock.now().toISOString(),
    });

    const opts = await auth.passkeyLoginOptions('researcher');
    expect(opts.allowCredentials).toEqual([{ id: credentialId, type: 'public-key' }]);

    const { challenge } = createWebAuthnChallenge(
      { rpId: 'app.example.org', origin: 'https://app.example.org', kind: 'login' },
      'secret',
      clock.now().getTime(),
    );
    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin: 'https://app.example.org',
      }),
    ).toString('base64url');

    const rpHash = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app.example.org')),
    );
    const authData = Buffer.alloc(37);
    rpHash.copy(authData, 0);
    authData[32] = 0x05;
    authData.writeUInt32BE(2, 33);

    const clientHash = Buffer.from(
      await crypto.subtle.digest('SHA-256', Buffer.from(clientDataJSON, 'base64url')),
    );
    const signature = sign('sha256', Buffer.concat([authData, clientHash]), privateKey).toString(
      'base64url',
    );

    const ok = await auth.loginWithPasskey(
      {
        credentialId,
        clientDataJSON,
        authenticatorData: authData.toString('base64url'),
        signature,
        expectedChallenge: challenge,
        expectedOrigin: 'https://app.example.org',
        expectedRpId: 'app.example.org',
      },
      CONTEXT,
    );
    expect(ok.outcome).toBe('success');

    // Wrong origin (phishing copy) must fail.
    const phished = await auth.loginWithPasskey(
      {
        credentialId,
        clientDataJSON,
        authenticatorData: authData.toString('base64url'),
        signature,
        expectedChallenge: challenge,
        expectedOrigin: 'https://evil.example.org',
        expectedRpId: 'evil.example.org',
      },
      CONTEXT,
    );
    expect(phished.outcome).toBe('invalid');
  });

  it('refuses expired, finished, tampered and malformed sessions', async () => {
    const { auth, sessions, clock } = setup();
    const result = await auth.login('researcher', 'CorrectHorse!99', CONTEXT);
    if (result.outcome !== 'success') throw new Error('login failed');
    const tampered = `${result.session.sessionId}.${'A'.repeat(43)}`;

    expect(await auth.authenticate(cookieFor(tampered))).toBeUndefined();
    expect(await auth.authenticate('amylase_session=not-a-token')).toBeUndefined();
    expect(await auth.authenticate(undefined)).toBeUndefined();
    expect(
      await auth.authenticate(cookieFor(`00000000-0000-4000-8000-999999999999.${'A'.repeat(43)}`)),
    ).toBeUndefined();
    await sessions.updateSession(result.session.sessionId, { status: 'finished' });
    expect(await auth.authenticate(cookieFor(result.token))).toBeUndefined();
    await sessions.updateSession(result.session.sessionId, { status: 'active' });
    clock.advanceMinutes(60);
    expect(await auth.authenticate(cookieFor(result.token))).toBeUndefined();
  });
});

describe('Password policy, TOTP, and WebAuthn helpers', () => {
  it('enforces password length, diversity, and username checks', () => {
    expect(validatePassword('short', 'researcher')).toContain('12');
    expect(validatePassword('aaaaaaaaaaaa', 'researcher')).toContain('distinct');
    expect(validatePassword('Researcher!123', 'researcher')).toContain('username');
    expect(validatePassword('lowercaseonly12', 'researcher')).toContain('3 of');
    expect(validatePassword('StrongPass!2026', 'researcher')).toBeUndefined();
    expect(validatePassword('correct horse battery staple', 'researcher')).toBeUndefined();
  });

  it('generates and verifies TOTP URIs and signed WebAuthn challenges', () => {
    const secret = generateTotpSecret();
    expect(buildTotpUri('researcher', secret)).toContain('otpauth://totp/');
    const step = 50_000;
    const code = computeTotpCode(secret, step);
    expect(verifyTotpCode(secret, code, step * 30_000)).toEqual({
      valid: true,
      matchedStep: step,
    });

    const { token } = createWebAuthnChallenge(
      { rpId: 'app.example', origin: 'https://app.example', kind: 'login' },
      'secret',
      1000,
    );
    expect(
      verifyWebAuthnChallenge(token, 'login', 'app.example', 'https://app.example', 'secret', 2000),
    ).toBeDefined();
    expect(
      verifyWebAuthnChallenge(
        `${token}x`,
        'login',
        'app.example',
        'https://app.example',
        'secret',
        2000,
      ),
    ).toBeUndefined();
  });

  it('decodes CBOR and registers an EC2 P-256 passkey via authenticatorData or attestationObject', async () => {
    const { auth, users } = setup();
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const x = Buffer.from(jwk.x ?? '', 'base64url');
    const y = Buffer.from(jwk.y ?? '', 'base64url');

    // Minimal CBOR COSE map: { 1: 2, 3: -7, -1: 1, -2: x(32), -3: y(32) }
    const cose = Buffer.concat([
      Uint8Array.from([0xa5]),
      Uint8Array.from([0x01, 0x02]),
      Uint8Array.from([0x03, 0x26]),
      Uint8Array.from([0x20, 0x01]),
      Uint8Array.from([0x21, 0x58, 0x20]),
      x,
      Uint8Array.from([0x22, 0x58, 0x20]),
      y,
    ]);
    expect(decodeCbor(cose).value).toBeInstanceOf(Map);

    const rpHash = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app.example')),
    );
    const credId = Buffer.from('cred-reg-1');
    const header = Buffer.alloc(55);
    rpHash.copy(header, 0);
    header[32] = 0x41; // UP + AT
    header.writeUInt32BE(0, 33);
    header.writeUInt16BE(credId.length, 53);
    const authData = Buffer.concat([header, credId, cose]);

    const clientDataJSON = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: 'chal-1',
        origin: 'https://app.example',
      }),
    ).toString('base64url');

    const registered = parseRegisteredPasskey({
      clientDataJSON,
      authenticatorData: authData.toString('base64url'),
      expectedChallenge: 'chal-1',
      expectedOrigin: 'https://app.example',
      expectedRpId: 'app.example',
      label: 'iPhone',
      nowIso: '2026-11-02T10:00:00.000Z',
    });
    expect(registered.credentialId).toBe(credId.toString('base64url'));
    expect(registered.algorithm).toBe(-7);

    // Also verify attestationObject CBOR path through AuthService.registerPasskey
    const attObj = Buffer.concat([
      Uint8Array.from([0xa1, 0x68]),
      Buffer.from('authData', 'ascii'),
      Uint8Array.from([0x58, authData.length]),
      authData,
    ]);
    const session = {
      sessionId: 's1',
      username: 'researcher',
      secretHash: 'h',
      startedAt: '2026-11-02T10:00:00.000Z',
      expiresAt: '2026-11-02T11:00:00.000Z',
      status: 'active' as const,
      timeZone: 'UTC',
      userAgent: 'Safari',
    };
    const saved = await auth.registerPasskey(session, {
      clientDataJSON,
      attestationObject: attObj.toString('base64url'),
      expectedChallenge: 'chal-1',
      expectedOrigin: 'https://app.example',
      expectedRpId: 'app.example',
    });
    expect(saved.credentialId).toBe(credId.toString('base64url'));
    expect(users.users.get('researcher')?.passkeys).toHaveLength(1);
  });
  it('covers TOTP error paths, WebAuthn RSA keys, and invalid registration/assertion cases', async () => {
    const secret = generateTotpSecret();
    expect(verifyTotpCode(secret, 'abc', 1_500_000).valid).toBe(false);
    expect(() => computeTotpCode('!!!', 1)).toThrow('Invalid Base32');
    // Skew window ±1 and replay rejection; whitespace/dashes ignored in Base32
    const step = 50_000;
    const prevCode = computeTotpCode(`${secret.slice(0, 4)}-${secret.slice(4)} `, step - 1);
    expect(verifyTotpCode(secret, prevCode, step * 30_000, step)).toEqual({ valid: false });
    expect(verifyTotpCode(secret, prevCode, step * 30_000)).toEqual({
      valid: true,
      matchedStep: step - 1,
    });
    expect(verifyTotpCode(secret, prevCode, 0)).toEqual({ valid: false });

    const { auth, users, clock } = setup();
    expect(await auth.passkeyLoginOptions('')).toEqual({ allowCredentials: [] });
    expect(await auth.passkeyLoginOptions(undefined)).toEqual({ allowCredentials: [] });
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const downgradeCredId = Buffer.from('downgrade-cred').toString('base64url');
    await users.addPasskey('researcher', {
      credentialId: downgradeCredId,
      publicKeySpki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      algorithm: -7,
      counter: 10,
      createdAt: clock.now().toISOString(),
    });
    const rpHash0 = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app.example')),
    );
    const ad = Buffer.alloc(37);
    rpHash0.copy(ad, 0);
    ad[32] = 0x05;
    ad.writeUInt32BE(5, 33); // lower than stored counter 10
    const cd0 = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: 'ch0', origin: 'https://app.example' }),
    ).toString('base64url');
    const cHash0 = Buffer.from(
      await crypto.subtle.digest('SHA-256', Buffer.from(cd0, 'base64url')),
    );
    const sig0 = sign('sha256', Buffer.concat([ad, cHash0]), privateKey).toString('base64url');
    expect(
      (
        await auth.loginWithPasskey(
          {
            credentialId: downgradeCredId,
            clientDataJSON: cd0,
            authenticatorData: ad.toString('base64url'),
            signature: sig0,
            expectedChallenge: 'ch0',
            expectedOrigin: 'https://app.example',
            expectedRpId: 'app.example',
          },
          CONTEXT,
        )
      ).outcome,
    ).toBe('invalid');

    // RSA (-257) COSE key registration & assertion error branches
    const { publicKey: rsaPub } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = rsaPub.export({ format: 'jwk' });
    const nBytes = Buffer.from(rsaJwk.n ?? '', 'base64url');
    const eBytes = Buffer.from(rsaJwk.e ?? '', 'base64url');
    const cborBytes = (b: Buffer): Buffer =>
      b.length < 24
        ? Buffer.concat([Uint8Array.from([0x40 | b.length]), b])
        : b.length < 256
          ? Buffer.concat([Uint8Array.from([0x58, b.length]), b])
          : Buffer.concat([Uint8Array.from([0x59, (b.length >> 8) & 0xff, b.length & 0xff]), b]);
    const rsaCose = Buffer.concat([
      Uint8Array.from([0xa4]),
      Uint8Array.from([0x01, 0x03]),
      Uint8Array.from([0x03, 0x39, 0x01, 0x00]), // -257
      Uint8Array.from([0x20]),
      cborBytes(nBytes),
      Uint8Array.from([0x21]),
      cborBytes(eBytes),
    ]);
    const rpHash = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode('app.example')),
    );
    const credId = Buffer.from('rsa-1');
    const hdr = Buffer.alloc(55);
    rpHash.copy(hdr, 0);
    hdr[32] = 0x41;
    hdr.writeUInt16BE(credId.length, 53);
    const rsaAuthData = Buffer.concat([hdr, credId, rsaCose]);
    const cd = Buffer.from(
      JSON.stringify({ type: 'webauthn.create', challenge: 'c1', origin: 'https://app.example' }),
    ).toString('base64url');

    const reg = parseRegisteredPasskey({
      clientDataJSON: cd,
      authenticatorData: rsaAuthData.toString('base64url'),
      expectedChallenge: 'c1',
      expectedOrigin: 'https://app.example',
      expectedRpId: 'app.example',
      nowIso: '2026-11-02T10:00:00.000Z',
    });
    expect(reg.algorithm).toBe(-257);

    expect(() => decodeCbor(new Uint8Array())).toThrow('Unexpected end');
    expect(() => decodeCbor(Uint8Array.from([0xc0]))).toThrow('Unsupported CBOR major');
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        expectedChallenge: 'c1',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'app.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('Missing authenticatorData');
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        authenticatorData: Buffer.alloc(10).toString('base64url'),
        expectedChallenge: 'c1',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'app.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('too short');
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        authenticatorData: rsaAuthData.toString('base64url'),
        expectedChallenge: 'wrong',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'app.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('Client data');
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        authenticatorData: rsaAuthData.toString('base64url'),
        expectedChallenge: 'c1',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'other.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('RP ID');

    const noUp = Buffer.from(rsaAuthData);
    noUp[32] = 0x40;
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        authenticatorData: noUp.toString('base64url'),
        expectedChallenge: 'c1',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'app.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('User presence');

    const noAt = Buffer.from(rsaAuthData);
    noAt[32] = 0x01;
    expect(() =>
      parseRegisteredPasskey({
        clientDataJSON: cd,
        authenticatorData: noAt.toString('base64url'),
        expectedChallenge: 'c1',
        expectedOrigin: 'https://app.example',
        expectedRpId: 'app.example',
        nowIso: '2026-11-02T10:00:00.000Z',
      }),
    ).toThrow('Attested credential');

    expect(
      verifyWebAuthnChallenge('not-two-parts', 'login', 'a', 'https://a', 's', 0),
    ).toBeUndefined();
    const { token: expToken } = createWebAuthnChallenge(
      { rpId: 'a', origin: 'https://a', kind: 'login' },
      's',
      0,
    );
    expect(
      verifyWebAuthnChallenge(expToken, 'login', 'a', 'https://a', 's', 999_999),
    ).toBeUndefined();
    expect(verifyWebAuthnChallenge(expToken, 'register', 'a', 'https://a', 's', 1)).toBeUndefined();
  });
});

describe('ScryptPasswordHasher', () => {
  const hasher = new ScryptPasswordHasher({ cost: 2 ** 10, blockSize: 8, parallelization: 1 });

  it('verifies the right password only, with a fresh salt each time', async () => {
    const first = await hasher.hash('correct horse battery');
    const second = await hasher.hash('correct horse battery');

    expect(first).toMatch(/^scrypt\$1024\$8\$1\$/);
    expect(first).not.toBe(second);
    expect(await hasher.verify('correct horse battery', first)).toBe(true);
    expect(await hasher.verify('wrong', first)).toBe(false);
  });

  it('rejects malformed stored hashes', async () => {
    expect(await hasher.verify('x', 'plain-text')).toBe(false);
    expect(await hasher.verify('x', 'scrypt$abc$8$1$c2FsdA==$a2V5')).toBe(false);
    expect(await hasher.verify('x', 'scrypt$1024$8$1$c2FsdA==$')).toBe(false);
  });
});

describe('session cookies', () => {
  it('parses cookies and supports __Host- prefix at root path', () => {
    const token = `00000000-0000-4000-8000-000000000001.${'a'.repeat(43)}`;

    expect(parseCookies('a=1; b = 2; a=3; broken').get('a')).toBe('1');
    expect(parseCookies(undefined).size).toBe(0);
    expect(parseToken(token)).toEqual({
      sessionId: '00000000-0000-4000-8000-000000000001',
      secret: 'a'.repeat(43),
    });
    expect(parseToken(`${token}.extra`)).toBeUndefined();
    expect(parseToken('abc.def')).toBeUndefined();
    expect(parseSessionCookie(cookieFor(token, HOST_SESSION_COOKIE))).toBeDefined();
  });

  it('sets secure, HttpOnly, SameSite-Strict cookies with __Host- at /', () => {
    expect(sessionCookie('t', '/prod/', 3600)).toBe(
      'amylase_session=t; Path=/prod/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict',
    );
    expect(sessionCookie('t', '/', 3600)).toBe(
      '__Host-amylase_session=t; Path=/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict',
    );
    expect(expiredSessionCookie('/prod/')).toContain('Max-Age=0');
  });

  it('normalises usernames', () => {
    expect(normalizeUsername('  Researcher')).toBe('researcher');
  });
});

describe('secret-box and encrypted TOTP', () => {
  it('encrypts and decrypts secrets with AES-256-GCM and rejects tampering', () => {
    const cipher = encryptSecret('JBSWY3DPEHPK3PXP', 'master-signing-key');
    expect(isEncryptedSecret(cipher)).toBe(true);
    expect(decryptSecret(cipher, 'master-signing-key')).toBe('JBSWY3DPEHPK3PXP');
    expect(() => decryptSecret(cipher, 'wrong-key')).toThrow();
    expect(() => decryptSecret('plaintext', 'master-signing-key')).toThrow();
    expect(() => decryptSecret('enc:v1:bad', 'master-signing-key')).toThrow();
  });

  it('verifies encrypted TOTP secrets in AuthService', async () => {
    const users = new InMemoryUsers();
    const sessions = new InMemorySessions();
    const clock = new TestClock();
    const secret = generateTotpSecret();
    const masterKey = 'signing-secret-123';
    users.add({
      username: 'researcher',
      passwordHash: 'hash:CorrectHorse!99',
      totpSecret: encryptSecret(secret, masterKey),
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    const auth = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), {
      ...SETTINGS,
      requireMfa: true,
      totpEncryptionKey: masterKey,
    });
    const step = Math.floor(clock.now().getTime() / 30_000);
    const code = computeTotpCode(secret, step);

    expect((await auth.login('researcher', 'CorrectHorse!99', CONTEXT)).outcome).toBe(
      'mfa-required',
    );
    expect((await auth.login('researcher', 'CorrectHorse!99', CONTEXT, code)).outcome).toBe(
      'success',
    );
  });

  it('decodes CBOR arrays and booleans used in attestationObject', () => {
    // 0xa2: { 1: [true, false], 2: null }
    const encoded = Uint8Array.from([0xa2, 0x01, 0x82, 0xf5, 0xf4, 0x02, 0xf6]);
    const decoded = decodeCbor(encoded).value as Map<unknown, unknown>;
    expect(decoded.get(1)).toEqual([true, false]);
    expect(decoded.get(2)).toBeNull();
  });

  it('reads secrets from AWS Secrets Manager over SigV4 HTTP', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ SecretString: 'resolved-signing-secret' }),
    });
    const secret = await readSecretsManagerValue(
      'arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:sig-AbCdEf',
      'us-east-1',
      () =>
        Promise.resolve({
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 'secret-access-key',
          sessionToken: 'session-token',
        }),
      fetchMock as unknown as typeof fetch,
      new Date('2026-12-07T00:00:00.000Z'),
    );
    expect(secret).toBe('resolved-signing-secret');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://secretsmanager.ap-southeast-2.amazonaws.com/',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
