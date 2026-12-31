/**
 * Creates, resets, configures TOTP MFA for, or disables an app user.
 *   npm run create-user -- <username> [--reset] [--no-totp] [--expires-minutes <n>] [--disable]
 * Passwords are read from a hidden TTY prompt; resetting or disabling invalidates active sessions.
 */
import { createInterface } from 'node:readline/promises';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { loadAppConfig } from '../infra/lib/config/app-config';
import { ScryptPasswordHasher } from '../src/auth/password-hasher';
import { validatePassword } from '../src/auth/password-policy';
import { decryptSecret, encryptSecret, isEncryptedSecret } from '../src/auth/secret-box';
import { buildTotpUri, generateTotpSecret, verifyTotpCode } from '../src/auth/totp';
import { normalizeUsername, USERNAME_PATTERN } from '../src/auth/users';
import {
  readSecretInput,
  readSigningSecret,
  readStackOutputs,
  requireStackOutputs,
} from './deployment';

const usersTable = (): string => {
  const fromEnv = process.env.USERS_TABLE;
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : requireStackOutputs().UsersTableName;
};

const sessionsTable = (): string | undefined => {
  const fromEnv = process.env.SESSIONS_TABLE;
  if (fromEnv !== undefined && fromEnv !== '') {
    return fromEnv;
  }
  try {
    return requireStackOutputs().SessionsTableName;
  } catch {
    return undefined;
  }
};

const parseMinutes = (args: readonly string[]): number | undefined => {
  const index = args.indexOf('--expires-minutes');
  if (index === -1) return undefined;
  const raw = Number(args[index + 1]);
  if (!Number.isInteger(raw) || raw < 1) {
    throw new Error('--expires-minutes must be a positive whole number.');
  }
  return raw;
};

const invalidateLastSession = async (
  client: DynamoDBDocumentClient,
  tableUsers: string,
  username: string,
  nowIso: string,
): Promise<void> => {
  const tableSessions = sessionsTable();
  if (tableSessions === undefined) return;
  const { Item } = await client.send(new GetCommand({ TableName: tableUsers, Key: { username } }));
  const lastSessionId: unknown = Item?.lastSessionId;
  if (typeof lastSessionId !== 'string') return;
  await client
    .send(
      new UpdateCommand({
        TableName: tableSessions,
        Key: { sessionId: lastSessionId, itemType: 'SESSION' },
        UpdateExpression: 'SET #status = :finished, finishedAt = :now',
        ConditionExpression: 'attribute_exists(sessionId) AND #status = :active',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':finished': 'finished', ':active': 'active', ':now': nowIso },
      }),
    )
    .catch(() => undefined);
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const reset = args.includes('--reset');
  const explicitTotp = args.includes('--totp');
  const disableTotp = args.includes('--no-totp');
  const setupTotp = !disableTotp;
  const disable = args.includes('--disable');
  const expiresMinutes = parseMinutes(args);
  const username = normalizeUsername(
    args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--expires-minutes') ??
      '',
  );
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(
      'Usage: npm run create-user -- <username> [--reset] [--no-totp] [--expires-minutes <n>] [--disable]',
    );
  }

  const config = loadAppConfig(process.env);
  if (config.allowedUsernames.length > 0 && !config.allowedUsernames.includes(username)) {
    throw new Error(`Only ${config.allowedUsernames.join(', ')} are listed in ALLOWED_USERNAMES.`);
  }

  const client = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: config.env.region ?? 'us-east-1' }),
  );
  const table = usersTable();
  const now = new Date();
  const nowIso = now.toISOString();

  if (disable) {
    await invalidateLastSession(client, table, username, nowIso);
    await client.send(
      new UpdateCommand({
        TableName: table,
        Key: { username },
        UpdateExpression: 'SET enabled = :no, disabled = :yes, passwordChangedAt = :now',
        ConditionExpression: 'attribute_exists(username)',
        ExpressionAttributeValues: { ':no': false, ':yes': true, ':now': nowIso },
      }),
    );
    console.log(`User ${username} has been disabled and active sessions invalidated.`);
    return;
  }

  const password = await readSecretInput(
    `New password for ${username} (at least 12 characters): `,
    'NEW_USER_PASSWORD_FILE',
    'NEW_USER_PASSWORD',
  );
  const passwordError = validatePassword(password, username);
  if (passwordError !== undefined) {
    throw new Error(passwordError);
  }
  if (
    process.env.NEW_USER_PASSWORD === undefined &&
    process.env.NEW_USER_PASSWORD_FILE === undefined
  ) {
    if (
      (await readSecretInput(
        'Repeat the password: ',
        'NEW_USER_PASSWORD_FILE',
        'NEW_USER_PASSWORD',
      )) !== password
    ) {
      throw new Error('The passwords do not match.');
    }
  }

  const passwordHash = await new ScryptPasswordHasher().hash(password);
  const region = config.env.region ?? 'us-east-1';
  const signingSecret = setupTotp ? await readSigningSecret(region, readStackOutputs()) : undefined;
  let totpSecret: string | undefined;
  let storedTotpSecret: string | undefined;
  let generatedNewTotp = false;
  if (setupTotp && signingSecret !== undefined) {
    if (reset && !explicitTotp) {
      const existing = await client.send(new GetCommand({ TableName: table, Key: { username } }));
      if (typeof existing.Item?.totpSecret === 'string') {
        storedTotpSecret = isEncryptedSecret(existing.Item.totpSecret)
          ? existing.Item.totpSecret
          : encryptSecret(existing.Item.totpSecret, signingSecret);
        totpSecret = decryptSecret(storedTotpSecret, signingSecret);
      }
    }
    if (totpSecret === undefined) {
      totpSecret = generateTotpSecret();
      storedTotpSecret = encryptSecret(totpSecret, signingSecret);
      generatedNewTotp = true;
    }
  }
  const expiryFields =
    expiresMinutes === undefined
      ? {}
      : {
          expiresAt: new Date(now.getTime() + expiresMinutes * 60_000).toISOString(),
          ttl: Math.floor(now.getTime() / 1000) + expiresMinutes * 60,
        };

  if (reset) {
    await invalidateLastSession(client, table, username, nowIso);
  }

  try {
    await client.send(
      new PutCommand({
        TableName: table,
        Item: {
          username,
          passwordHash,
          enabled: true,
          disabled: false,
          createdAt: nowIso,
          passwordChangedAt: nowIso,
          failedAttempts: 0,
          ...(storedTotpSecret === undefined ? {} : { totpSecret: storedTotpSecret }),
          ...expiryFields,
        },
        ...(reset ? {} : { ConditionExpression: 'attribute_not_exists(username)' }),
      }),
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      throw new Error(`User ${username} already exists. Add --reset to set a new password.`, {
        cause: error,
      });
    }
    throw error;
  }

  console.log(
    reset
      ? `Password for ${username} has been reset (existing sessions ended).`
      : `User ${username} created.`,
  );
  if (totpSecret !== undefined && generatedNewTotp) {
    console.log('\nTwo-factor authentication (TOTP) setup:');
    console.log(`  Account:   ${username}`);
    console.log(`  Issuer:    Amylase Sensor`);
    console.log(`  Setup Key: ${totpSecret}`);
    console.log(`  OTPAuth:   ${buildTotpUri(username, totpSecret)}`);
    console.log(
      'Enter the Setup Key into Apple Passwords (Verification Code -> Enter Setup Key) or your authenticator app.',
    );

    if (process.stdin.isTTY && !args.includes('--skip-totp-verify')) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = (
            await rl.question('Verify 6-digit code from your app (or press Enter to skip): ')
          ).trim();
          if (code === '') {
            break;
          }
          if (verifyTotpCode(totpSecret, code, Date.now()).valid) {
            console.log('Confirmed! Your authenticator app is generating matching codes.');
            break;
          }
          console.log('That code did not match. Wait for the next 6-digit code and try again.');
        }
      } finally {
        rl.close();
      }
    }
  }
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
