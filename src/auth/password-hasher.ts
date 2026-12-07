import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, encoded: string): Promise<boolean>;
}

export interface ScryptParameters {
  readonly cost: number;
  readonly blockSize: number;
  readonly parallelization: number;
}

/** OWASP-recommended scrypt settings (N = 2^17, r = 8, p = 1). */
export const DEFAULT_SCRYPT: ScryptParameters = {
  cost: 2 ** 17,
  blockSize: 8,
  parallelization: 1,
};

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

const deriveKey = (
  password: string,
  salt: Buffer,
  length: number,
  options: ScryptOptions,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, length, options, (error, key) => {
      if (error) {
        reject(error);
      } else {
        resolve(key);
      }
    });
  });

const options = ({ cost, blockSize, parallelization }: ScryptParameters): ScryptOptions => ({
  N: cost,
  r: blockSize,
  p: parallelization,
  maxmem: 256 * cost * blockSize,
});

/** Hashes as "scrypt$N$r$p$salt$key" (base64), so parameters can be raised later without breaking old hashes. */
export class ScryptPasswordHasher implements PasswordHasher {
  constructor(private readonly parameters: ScryptParameters = DEFAULT_SCRYPT) {}

  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_LENGTH);
    const key = await deriveKey(password, salt, KEY_LENGTH, options(this.parameters));
    const { cost, blockSize, parallelization } = this.parameters;
    return [
      'scrypt',
      cost,
      blockSize,
      parallelization,
      salt.toString('base64'),
      key.toString('base64'),
    ].join('$');
  }

  async verify(password: string, encoded: string): Promise<boolean> {
    const [scheme, cost, blockSize, parallelization, salt, key] = encoded.split('$');
    if (scheme !== 'scrypt' || salt === undefined || key === undefined) {
      return false;
    }
    const expected = Buffer.from(key, 'base64');
    const parameters = {
      cost: Number(cost),
      blockSize: Number(blockSize),
      parallelization: Number(parallelization),
    };
    if (
      !Object.values(parameters).every((value) => Number.isInteger(value) && value > 0) ||
      expected.length === 0
    ) {
      return false;
    }
    const actual = await deriveKey(
      password,
      Buffer.from(salt, 'base64'),
      expected.length,
      options(parameters),
    );
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}
