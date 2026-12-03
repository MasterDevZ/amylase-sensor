import { AuthService } from '../../../src/auth/auth-service';
import { ScryptPasswordHasher } from '../../../src/auth/password-hasher';
import {
  expiredSessionCookie,
  parseCookies,
  parseToken,
  SESSION_COOKIE,
  sessionCookie,
} from '../../../src/auth/session-token';
import { normalizeUsername } from '../../../src/auth/users';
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
  lockMinutes: 15,
  allowedUsernames: new Set(['aakriti']),
};

const CONTEXT = { timeZone: 'Asia/Kolkata', userAgent: 'Safari' };

const setup = () => {
  const users = new InMemoryUsers();
  const sessions = new InMemorySessions();
  const clock = new TestClock();
  users.add({
    username: 'aakriti',
    passwordHash: 'hash:correct horse',
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  const auth = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), SETTINGS);
  return { users, sessions, clock, auth };
};

const cookieFor = (token: string): string => `other=1; ${SESSION_COOKIE}=${token}`;

describe('AuthService', () => {
  it('starts a 60-minute session and stores only a hash of the cookie secret', async () => {
    const { auth, sessions, users } = setup();

    const result = await auth.login(' Aakriti', 'correct horse', CONTEXT);

    expect(result.outcome).toBe('success');
    if (result.outcome !== 'success') return;
    const stored = sessions.sessions.get(result.session.sessionId);
    expect(stored?.expiresAt).toBe('2026-11-02T11:00:00.000Z');
    expect(stored?.timeZone).toBe('Asia/Kolkata');
    expect(result.token).toContain(result.session.sessionId);
    expect(stored?.secretHash).not.toBe(result.token.split('.')[1]);
    expect(users.users.get('aakriti')?.lastSessionId).toBe(result.session.sessionId);
    expect(await auth.authenticate(cookieFor(result.token))).toEqual(stored);
  });

  it('links each new session to the previous one', async () => {
    const { auth } = setup();
    const first = await auth.login('aakriti', 'correct horse', CONTEXT);
    const second = await auth.login('aakriti', 'correct horse', CONTEXT);

    expect(
      first.outcome === 'success' &&
        second.outcome === 'success' &&
        second.session.previousSessionId === first.session.sessionId,
    ).toBe(true);
  });

  it('rejects wrong passwords and unknown users the same way', async () => {
    const { auth } = setup();
    const verify = jest.spyOn(plainHasher, 'verify');

    expect(await auth.login('aakriti', 'wrong', CONTEXT)).toEqual({ outcome: 'invalid' });
    expect(await auth.login('nobody', 'wrong', CONTEXT)).toEqual({ outcome: 'invalid' });
    expect(verify).toHaveBeenCalledTimes(2);
    verify.mockRestore();
  });

  it('refuses anyone outside the allow-list, even with a correct password or an existing session', async () => {
    const { auth, users, sessions, clock } = setup();
    users.add({
      username: 'intruder',
      passwordHash: 'hash:correct horse',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    const verify = jest.spyOn(plainHasher, 'verify');

    expect(await auth.login('intruder', 'correct horse', CONTEXT)).toEqual({ outcome: 'invalid' });
    expect(verify).toHaveBeenCalledTimes(1);
    verify.mockRestore();
    const signedIn = await auth.login('aakriti', 'correct horse', CONTEXT);
    if (signedIn.outcome !== 'success') throw new Error('login failed');
    const narrower = new AuthService(users, sessions, plainHasher, clock, sequentialIds(), {
      ...SETTINGS,
      allowedUsernames: new Set(['someone-else']),
    });
    expect(await narrower.authenticate(cookieFor(signedIn.token))).toBeUndefined();
  });

  it('locks the account for 15 minutes after 5 failed attempts', async () => {
    const { auth, clock } = setup();
    for (let attempt = 1; attempt < 5; attempt += 1) {
      expect((await auth.login('aakriti', 'wrong', CONTEXT)).outcome).toBe('invalid');
    }

    expect(await auth.login('aakriti', 'wrong', CONTEXT)).toEqual({
      outcome: 'locked',
      retryAfterMinutes: 15,
    });
    expect(await auth.login('aakriti', 'correct horse', CONTEXT)).toEqual({
      outcome: 'locked',
      retryAfterMinutes: 15,
    });

    clock.advanceMinutes(16);
    expect((await auth.login('aakriti', 'correct horse', CONTEXT)).outcome).toBe('success');
  });

  it('still locks the account when many wrong guesses arrive at the same time', async () => {
    const { auth } = setup();

    const results = await Promise.all(
      Array.from({ length: 12 }, () => auth.login('aakriti', 'wrong', CONTEXT)),
    );

    expect(results.filter((result) => result.outcome === 'locked').length).toBeGreaterThan(0);
    expect((await auth.login('aakriti', 'correct horse', CONTEXT)).outcome).toBe('locked');
  });

  it('refuses expired, finished, tampered and malformed sessions', async () => {
    const { auth, sessions, clock } = setup();
    const result = await auth.login('aakriti', 'correct horse', CONTEXT);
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
  it('parses cookies and only accepts well-formed tokens', () => {
    const token = `00000000-0000-4000-8000-000000000001.${'a'.repeat(43)}`;

    expect(parseCookies('a=1; b = 2; a=3; broken').get('a')).toBe('1');
    expect(parseCookies(undefined).size).toBe(0);
    expect(parseToken(token)).toEqual({
      sessionId: '00000000-0000-4000-8000-000000000001',
      secret: 'a'.repeat(43),
    });
    expect(parseToken(`${token}.extra`)).toBeUndefined();
    expect(parseToken('abc.def')).toBeUndefined();
  });

  it('sets secure, HttpOnly, SameSite-Strict cookies scoped to the stage', () => {
    expect(sessionCookie('t', '/prod/', 3600)).toBe(
      'amylase_session=t; Path=/prod/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict',
    );
    expect(expiredSessionCookie('/prod/')).toContain('Max-Age=0');
  });

  it('normalises usernames', () => {
    expect(normalizeUsername('  Aakriti')).toBe('aakriti');
  });
});
