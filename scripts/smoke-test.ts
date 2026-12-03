/**
 * End-to-end smoke test of the deployed app and every endpoint it exposes. Signs in as the
 * `smoketesting` account, runs a full experiment (white -> blank -> sample -> PDF), checks the security
 * baseline (headers, cookies, CORS, input validation, upload scanning and quarantine, device blocking,
 * sign-out on the server), checks DynamoDB and S3, then deletes everything it created and confirms
 * that nothing is left. The checks themselves are in scripts/smoke/checks/.
 *   $env:SMOKE_TEST_PASSWORD = '<password>'; npm run smoke
 * Needs AWS credentials and cdk-outputs.json from `npm run deploy`.
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { loadAppConfig } from '../infra/lib/config/app-config';
import { requireStackOutputs, ROOT } from './deployment';
import { SmokeAws } from './smoke/aws';
import { Browser } from './smoke/browser';
import { experimentChecks } from './smoke/checks/experiment';
import { signOutChecks } from './smoke/checks/sign-out';
import { siteChecks } from './smoke/checks/site';
import { newState, type SmokeContext } from './smoke/context';
import { SMOKE_USERNAME } from './smoke/fixtures';
import { describeError, expect, Runner } from './smoke/runner';

const main = async (): Promise<boolean> => {
  const password = process.env.SMOKE_TEST_PASSWORD;
  if (password === undefined || password === '') {
    throw new Error(`Set SMOKE_TEST_PASSWORD to the password of the ${SMOKE_USERNAME} account.`);
  }
  const outputs = requireStackOutputs();
  const config = loadAppConfig(process.env);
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
    password,
    sessionMinutes: config.sessionMinutes,
    jpeg: new Uint8Array(readFileSync(path.join(ROOT, 'Reference Doc', 'Image.jpg'))),
    aws: new SmokeAws(outputs, config.env.region ?? 'us-east-1'),
    runner,
    browser: newBrowser(),
    newBrowser,
    state: newState(),
  };
  console.log(`Smoke testing ${base}`);
  let stoppedBy: unknown;
  try {
    await siteChecks(ctx);
    await experimentChecks(ctx);
    await signOutChecks(ctx);
  } catch (error) {
    stoppedBy = error;
  }
  const { sessionIds } = ctx.state;
  const deviceIds = browsers.flatMap((browser) =>
    browser.deviceId === undefined ? [] : [browser.deviceId],
  );
  await runner.check('Clean-up removed everything the smoke test created', async () => {
    const problems = await ctx.aws.cleanUp(sessionIds, deviceIds);
    const left = await ctx.aws.leftovers(sessionIds, deviceIds);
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
