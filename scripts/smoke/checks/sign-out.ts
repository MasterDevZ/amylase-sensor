import { sessionCookieName } from '../../../src/auth/session-token';
import { computeTotpCode } from '../../../src/auth/totp';
import { DOWNLOAD_URL_SECONDS, type ReportDownload } from '../../../src/sessions/session-service';
import { expectTemporaryLink, readJson, send } from '../browser';
import { prerequisites, type SmokeContext } from '../context';
import { expect } from '../runner';

/** Signing in again after the experiment: previous report, experiment isolation and sign-out. */
export const signOutChecks = async (ctx: SmokeContext): Promise<void> => {
  const { runner, browser, state } = ctx;
  const needs = prerequisites(state);

  await runner.check(
    'Signing in again offers the previous report through a temporary link',
    async () => {
      const login = await browser.json<{ sessionId: string }>('POST', 'api/login', 200, {
        username: ctx.username,
        password: ctx.password,
        ...(ctx.totpSecret === undefined
          ? {}
          : { totpCode: computeTotpCode(ctx.totpSecret, Math.floor(Date.now() / 30_000) + 1) }),
        timeZone: 'Asia/Kolkata',
      });
      state.sessionIds.push(login.sessionId);
      state.secondSessionId = login.sessionId;
      expect(login.sessionId !== state.sessionId, 'the new experiment reused the old ID');
      const previous = await browser.json<ReportDownload>(
        'POST',
        'api/session/previous-report',
        200,
        {},
      );
      expect(
        new URL(previous.reportUrl).pathname.endsWith(
          `/sessions/${String(state.sessionId)}/report.pdf`,
        ),
        'the previous report is not the last experiment',
      );
      await expectTemporaryLink(previous.reportUrl, DOWNLOAD_URL_SECONDS);
      return undefined;
    },
    needs.finished,
  );

  await runner.check(
    "One experiment cannot complete another experiment's photo",
    async () => {
      expect(state.whitePhotoId !== undefined, 'no photo from the first experiment');
      const response = await browser.request(
        'POST',
        `api/session/photos/${state.whitePhotoId}/complete`,
        {},
      );
      const body = await readJson<{ error?: string }>(
        response,
        "completing the first experiment's photo",
      );
      expect(
        response.status === 404,
        `the second experiment reached the first one's photo: ${String(response.status)} ${String(body.error)}`,
      );
      return undefined;
    },
    needs.signedInAgain,
  );

  await runner.check(
    'Signing out ends the new experiment on the server and clears the cookie',
    async () => {
      const cookieName = sessionCookieName(ctx.basePath);
      const oldCookie = browser.cookie(cookieName);
      const logout = await browser.json<{ signedOut: boolean }>('POST', 'api/logout', 200, {});
      expect(logout.signedOut, 'logout was not confirmed');
      const cleared = browser.lastSetCookie(cookieName);
      expect(
        cleared?.startsWith(`${cookieName}=;`) === true && cleared.includes('Max-Age=0'),
        `the sign-in cookie was not cleared: ${String(cleared)}`,
      );
      expect(
        (await browser.request('GET', 'api/session')).status === 401,
        'still signed in after logout',
      );
      expect(oldCookie !== undefined, 'there was no sign-in cookie to replay');
      const replay = await send(new URL('api/session', ctx.base), {
        headers: { Cookie: `${cookieName}=${oldCookie}` },
        redirect: 'manual',
      });
      expect(
        replay.status === 401,
        `the old sign-in cookie still works after signing out (${String(replay.status)})`,
      );
      const ended = await ctx.aws.sessionItem(String(state.secondSessionId));
      expect(ended?.status === 'finished', 'the experiment is still active after logout');
      return undefined;
    },
    needs.signedInAgain,
  );
};
