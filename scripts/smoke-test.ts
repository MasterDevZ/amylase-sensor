/**
 * End-to-end smoke test of the deployed app and every endpoint it exposes.
 * Creates an ephemeral temporary `smoke-<hex>` user (deleted in cleanup), runs a full experiment
 * (white -> blank -> sample -> PDF), checks the security baseline (headers, cookies, CORS, input
 * validation, upload scanning and quarantine, device/IP blocking, sign-out), checks DynamoDB and S3,
 * then deletes everything it created and confirms nothing is left.
 *   npm run smoke
 * Needs AWS credentials and cdk-outputs.json from `npm run deploy`.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { loadAppConfig } from '../infra/lib/config/app-config';
import { ScryptPasswordHasher } from '../src/auth/password-hasher';
import { encryptSecret } from '../src/auth/secret-box';
import { generateTotpSecret } from '../src/auth/totp';
import { readSecretInput, readSigningSecret, requireStackOutputs, ROOT } from './deployment';
import { SmokeAws } from './smoke/aws';
import { Browser } from './smoke/browser';
import { experimentChecks } from './smoke/checks/experiment';
import { signOutChecks } from './smoke/checks/sign-out';
import { siteChecks } from './smoke/checks/site';
import { newState, type SmokeContext } from './smoke/context';
import { describeError, expect, Runner } from './smoke/runner';

const main = async (): Promise<boolean> => {
  const outputs = requireStackOutputs();
  const config = loadAppConfig(process.env);
  const region = config.env.region ?? 'us-east-1';
  const aws = new SmokeAws(outputs, region);

  let username = process.env.SMOKE_TEST_USERNAME?.trim() ?? '';
  let password: string;
  let totpSecret: string;
  let ephemeralUser = false;

  if (username !== '') {
    password = await readSecretInput(
      `Password for smoke test user ${username}: `,
      'SMOKE_TEST_PASSWORD_FILE',
      'SMOKE_TEST_PASSWORD',
    );
    totpSecret = await readSecretInput(
      `TOTP secret for smoke test user ${username}: `,
      'SMOKE_TEST_TOTP_SECRET_FILE',
      'SMOKE_TEST_TOTP_SECRET',
    );
  } else {
    ephemeralUser = true;
    username = `smoke-${randomBytes(4).toString('hex')}`;
    password = `${randomBytes(18).toString('base64url')}Aa1!`;
    totpSecret = generateTotpSecret();
    const signingSecret = await readSigningSecret(region, outputs);
    const now = new Date();
    await aws.addUser({
      username,
      passwordHash: await new ScryptPasswordHasher().hash(password),
      totpSecret: encryptSecret(totpSecret, signingSecret),
      enabled: true,
      disabled: false,
      createdAt: now.toISOString(),
      passwordChangedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
      ttl: Math.floor(now.getTime() / 1000) + 30 * 60,
      failedAttempts: 0,
    });
  }

  const base = outputs.ApiUrl.replace(/\/?$/, '/');
  const runner = new Runner();
  const browsers: Browser[] = [];
  const newBrowser = (userAgent?: string): Browser => {
    const browser = new Browser(base, userAgent);
    browsers.push(browser);
    return browser;
  };
  const ctx: SmokeContext = {
    base,
    basePath: new URL(base).pathname,
    outputs,
    username,
    password,
    ...(totpSecret === '' ? {} : { totpSecret }),
    sessionMinutes: config.sessionMinutes,
    jpeg: new Uint8Array(readFileSync(path.join(ROOT, 'Reference Doc', 'Image.jpg'))),
    aws,
    runner,
    browser: newBrowser(),
    newBrowser,
    state: newState(),
  };
  console.log(`Smoke testing ${base} as ${username}`);
  let stoppedBy: unknown;
  try {
    await siteChecks(ctx);
    await experimentChecks(ctx);
    await signOutChecks(ctx);
  } catch (error) {
    stoppedBy = error;
  }
  const { sessionIds, testIps } = ctx.state;
  const deviceIds = browsers.flatMap((browser) =>
    browser.deviceId === undefined ? [] : [browser.deviceId],
  );
  await runner.check('Clean-up removed everything the smoke test created', async () => {
    if (ephemeralUser) {
      await ctx.aws.removeTemporaryUser(username);
    }
    const problems = await ctx.aws.cleanUp(sessionIds, deviceIds, username, testIps);
    const left = await ctx.aws.leftovers(sessionIds, deviceIds, username);
    expect(
      problems.length === 0 && left.length === 0,
      [...problems, ...left.map((thing) => `left behind: ${thing}`)].join('; '),
    );
    return `${String(sessionIds.length)} experiment(s), ${String(deviceIds.length)} browser device(s)`;
  });
  const passed = runner.report();
  if (stoppedBy !== undefined) {
    console.error(`The smoke test stopped early: ${describeError(stoppedBy)}`);
    return false;
  }
  return passed;
};

main()
  .then((passed) => {
    if (!passed) {
      process.exitCode = 1;
    }
  })
  .catch((error: unknown) => {
    console.error(describeError(error));
    process.exitCode = 1;
  });
