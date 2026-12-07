/**
 * Encrypts a secret value for safe storage in CI/local environment variables (`enc:v1:...`).
 *   npm run encrypt-secret
 * Provide the encryption key via ENV_SECRET_KEY_FILE, ENV_SECRET_KEY, or a hidden prompt.
 */
import { encryptSecret } from '../src/auth/secret-box';
import { readSecretInput } from './deployment';

const main = async (): Promise<void> => {
  const masterKey = await readSecretInput(
    'Encryption key (ENV_SECRET_KEY): ',
    'ENV_SECRET_KEY_FILE',
    '__NO_ENV_FALLBACK__',
  );
  if (masterKey === '') {
    throw new Error('Encryption key must not be empty.');
  }
  const secret = await readSecretInput(
    'Secret value to encrypt: ',
    'SECRET_VALUE_FILE',
    '__NO_ENV_FALLBACK__',
  );
  if (secret === '') {
    throw new Error('Secret value must not be empty.');
  }
  console.log(encryptSecret(secret, masterKey));
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
