# Amylase Sensor - runbook

How to tear down and redeploy the app without losing users, credentials, experiments, or device
records. How the app works is in [README.md](README.md).

## At a glance

| Item        | Value                                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------- |
| Stack       | `AmylaseSensorStack` (CloudFormation, deployed with AWS CDK)                                       |
| App address | `ApiUrl` in `cdk-outputs.json` (stable when `CUSTOM_DOMAIN_NAME` is set; CloudFront URL otherwise) |
| Backups     | `~/.amylase-sensor-backups/<date-time>/` (outside synced folders, AES-256-GCM encrypted)           |
| Tools       | Node.js 22+, npm, AWS CLI v2                                                                       |

## App users

- Enabled users live in `UsersTable`. Real usernames are not published in `infra/lib/config/app-config.ts`;
  you can optionally restrict sign-in further at deploy time via `ALLOWED_USERNAMES`.
- **Passwords & secrets:** Stored only as scrypt hashes; TOTP seeds are AES-256-GCM encrypted in
  `UsersTable` using the stack's `SigningSecret` from AWS Secrets Manager (resolved via ARN at runtime,
  never placed as plaintext in Lambda env vars). Existing password hashes, encrypted TOTP secrets, and
  passkey credentials are preserved across encrypted backups and restores.
- **Create a user (TOTP MFA enabled by default):** `npm run create-user -- <username>`
- **Reset a password (preserves TOTP and invalidates active sessions immediately):** `npm run create-user -- <username> --reset`
- **Disable a user (invalidates active sessions immediately):** `npm run create-user -- <username> --disable`
- **Smoke test:** `npm run smoke` creates an ephemeral `smoke-<hex>` account with a 30-minute TTL
  and deletes all test data afterward (no permanent test user or CLI password history required).

## Settings

| Setting                            | Value                                                     | Where                                                         |
| ---------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- |
| Experiment length                  | 60 minutes                                                | `sessionMinutes`, `infra/lib/config/app-config.ts`            |
| Final page and its PDF link        | 15 minutes, then back to the sign-in page                 | `PAGE_LIFETIME_MS`, `src/web/session-view.ts`                 |
| Photos, previews and reports in S3 | Deleted 7 days after upload                               | `fileRetentionDays`, `infra/lib/config/app-config.ts`         |
| DynamoDB record TTL                | 90 days on sessions and non-override device records       | `auth-service.ts`, `device-access.ts`                         |
| Account login delay                | Progressive backoff (5s–300s) after 5 failed attempts     | `maxFailedAttempts`, `maxDelaySeconds`, `src/handlers/app.ts` |
| Device / IP block                  | 6th wrong password or 3rd unsafe upload: 10 minutes       | `DEFAULT_DEVICE_RULES`, `src/security/device-access.ts`       |
| Permanent device ban               | Cookie-identified device's 3rd block (IPs require review) | `DEFAULT_DEVICE_RULES`, `src/security/device-access.ts`       |
| Request limit                      | 10 req/s (burst 20) + WAF per-IP rate limit               | `throttling`, `infra/lib/config/app-config.ts`, `api-waf.ts`  |
| Lambda concurrency cap             | Optional via `RESERVED_CONCURRENT_EXECUTIONS` env var     | `reservedConcurrentExecutions`, `app-config.ts`               |
| Logs                               | Kept for 1 month (retained on stack deletion)             | `logRetention`, `infra/lib/config/app-config.ts`              |
| Dilution                           | "Pending" until the dilution model is added               | `pendingDilutionModel`, `src/analysis/dilution.ts`            |

## Before you start

1. Ensure Node.js 22+ is installed and run `npm ci` if `node_modules` is missing.
2. Authenticate with a least-privilege IAM deployment role for your target AWS account and region
   (`aws sts get-caller-identity`). Avoid broad administrator roles for routine deploys.
3. Verify commit signatures and run all checks before deploying:
   ```bash
   npm run verify:commits
   npm run check
   ```

## Deleting the app

```bash
npm run destroy
```

1. An encrypted backup is taken first (prompting for your backup passphrase). If it fails, nothing is deleted.
2. Confirm deleting `AmylaseSensorStack` when CDK prompts.

Tables, S3 buckets, Secrets Manager secrets, and CloudWatch log groups are **retained** on stack
deletion to preserve data and audit logs.

## Bringing the app back

```bash
npm run check
npm run redeploy
```

`npm run redeploy`:

1. Takes an encrypted backup of existing tables if present.
2. Bootstraps CDK with the custom qualifier `amylasesns` (`cdk bootstrap --qualifier amylasesns`).
3. Deploys `AmylaseSensorStack` (with interactive IAM approval prompts kept enabled).
4. Verifies the newest backup's HMAC signature, SHA-256 checksums, and AES-256-GCM encryption before
   restoring users, experiments, device records, and active previews/reports (never overwriting).

Then:

5. Wait 10–15 minutes on a brand-new deployment for CloudFront propagation.
6. Run `npm run smoke` and confirm all checks pass and all smoke-test data is removed.
7. Share the app URL (`ApiUrl` in `cdk-outputs.json`, or your configured `CUSTOM_DOMAIN_NAME`). Note
   that passkeys are bound to the domain/origin; using a fixed `CUSTOM_DOMAIN_NAME` prevents URL
   changes across redeploys.

## Backups

- `npm run backup` creates an encrypted, HMAC-signed snapshot in `~/.amylase-sensor-backups/<timestamp>/`
  (or `BACKUP_DIR` if set). Keep backups outside cloud-synced folders.
- Old backups past `BACKUP_RETENTION_DAYS` (default `30`) are pruned automatically after a successful backup.
- `npm run restore` verifies integrity and decrypts the newest backup; pass a folder path to restore
  a specific backup. For non-interactive automation, pass the passphrase via `BACKUP_PASSPHRASE_FILE`
  instead of shell command lines.

## Troubleshooting

| Problem                                            | Fix                                                                                                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ExpiredToken`, `Unable to locate credentials`     | Refresh your AWS CLI session credentials                                                                     |
| `cdk bootstrap` fails: asset bucket already exists | If `CDKToolkit` was deleted while its bucket was retained, empty and delete the retained bucket, then re-run |
| Smoke test: `not served through CloudFront`        | Wait 10–15 minutes after a new deployment and re-run                                                         |
| Smoke test shows `403` on script payloads          | Expected: the stack's AWS WAFv2 WebACL blocks script injection patterns before requests reach Lambda         |
| Restore fails integrity check                      | Verify the backup passphrase and confirm `manifest.json` / `.enc` files were not altered                     |
| User cannot sign in                                | Wait for progressive delay to clear (or use a trusted `allowed` device), check TOTP clock, or run `--reset`  |
