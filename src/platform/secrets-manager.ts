import { createHash, createHmac } from 'node:crypto';

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

const secretRegion = (secretId: string, fallbackRegion: string): string => {
  if (secretId.startsWith('arn:aws:secretsmanager:')) {
    const regionPart = secretId.split(':')[3];
    if (regionPart !== undefined && regionPart !== '') {
      return regionPart;
    }
  }
  return fallbackRegion;
};

/**
 * Fetches a secret value from AWS Secrets Manager over SigV4 HTTPS without bundling a dedicated
 * Secrets Manager SDK client, so secrets never have to be stored in Lambda environment variables.
 */
export const readSecretsManagerValue = async (
  secretId: string,
  fallbackRegion: string,
  getCredentials: () => Promise<AwsCredentials>,
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date(),
): Promise<string> => {
  const region = secretRegion(secretId, fallbackRegion);
  const host = `secretsmanager.${region}.amazonaws.com`;
  const endpoint = `https://${host}/`;
  const payload = JSON.stringify({ SecretId: secretId });
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const creds = await getCredentials();

  const headers: Record<string, string> = {
    'content-type': 'application/x-amz-json-1.1',
    host,
    'x-amz-date': amzDate,
    'x-amz-target': 'secretsmanager.GetSecretValue',
    ...(creds.sessionToken === undefined ? {} : { 'x-amz-security-token': creds.sessionToken }),
  };

  const sortedNames = Object.keys(headers).sort();
  const canonicalHeaders = sortedNames.map((name) => `${name}:${headers[name] ?? ''}\n`).join('');
  const signedHeaders = sortedNames.join(';');
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    sha256Hex(payload),
  ].join('\n');

  const scope = `${dateStamp}/${region}/secretsmanager/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${creds.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 'secretsmanager');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: payload,
  });

  if (!response.ok) {
    throw new Error(`Secrets Manager GetSecretValue failed (${String(response.status)}).`);
  }
  const body = (await response.json()) as { SecretString?: unknown };
  if (typeof body.SecretString !== 'string' || body.SecretString === '') {
    throw new Error('Secrets Manager response did not contain SecretString.');
  }
  return body.SecretString;
};
