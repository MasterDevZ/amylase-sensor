/**
 * Creates an app user, or with --reset sets a new password. Needs AWS credentials for the account.
 *   npm run create-user -- <username> [--reset]
 * The password is typed at a hidden prompt; only its scrypt hash is stored.
 */
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { loadAppConfig } from '../infra/lib/config/app-config';
import { ScryptPasswordHasher } from '../src/auth/password-hasher';
import { normalizeUsername, USERNAME_PATTERN } from '../src/auth/users';
import { requireStackOutputs } from './deployment';

const MIN_PASSWORD_LENGTH = 12;

const usersTable = (): string => {
  const fromEnv = process.env.USERS_TABLE;
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : requireStackOutputs().UsersTableName;
};

const readHidden = (prompt: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      reject(new Error('Run this command in an interactive terminal.'));
      return;
    }
    let value = '';
    const finish = (error?: Error): void => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (error === undefined) {
        resolve(value);
      } else {
        reject(error);
      }
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u0003') {
          finish(new Error('Cancelled.'));
          return;
        }
        value =
          character === '\u007f' || character === '\b' ? value.slice(0, -1) : value + character;
      }
    };
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
  });

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const reset = args.includes('--reset');
  const username = normalizeUsername(args.find((arg) => !arg.startsWith('--')) ?? '');
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(
      'Usage: npm run create-user -- <username> [--reset]  (3-32 characters: a-z, 0-9, ., _ or -)',
    );
  }

  const config = loadAppConfig(process.env);
  const allowed = config.allowedUsernames;
  if (!allowed.includes(username)) {
    throw new Error(
      `Only ${allowed.join(', ')} can sign in. Add the name to allowedUsernames in infra/lib/config/app-config.ts and redeploy first.`,
    );
  }

  const password = await readHidden(
    `New password for ${username} (at least ${String(MIN_PASSWORD_LENGTH)} characters): `,
  );
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The password must have at least ${String(MIN_PASSWORD_LENGTH)} characters.`);
  }
  if ((await readHidden('Repeat the password: ')) !== password) {
    throw new Error('The passwords do not match.');
  }

  const passwordHash = await new ScryptPasswordHasher().hash(password);
  const client = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: config.env.region ?? 'us-east-1' }),
  );
  try {
    await client.send(
      new PutCommand({
        TableName: usersTable(),
        Item: { username, passwordHash, createdAt: new Date().toISOString(), failedAttempts: 0 },
        ...(reset ? {} : { ConditionExpression: 'attribute_not_exists(username)' }),
      }),
    );
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) {
      throw new Error(`User ${username} already exists. Add --reset to set a new password.`);
    }
    throw error;
  }
  console.log(reset ? `Password for ${username} has been reset.` : `User ${username} created.`);
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
