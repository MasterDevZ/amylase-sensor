# Amylase Sensor

A mobile web app for smartphone colorimetric amylase experiments. Photograph the tubes on a phone
(for example iPhone Safari), calibrate colours against plain white paper and a blank tube, and
download a PDF report at the end of each session.

> Research measurement — not a medical diagnosis.

It runs on AWS: CloudFront (with optional Route 53 + ACM custom domain) -> Regional API Gateway
REST API (`prod` stage, protected by a stack-owned AWS WAFv2 WebACL) -> one concurrency-capped
Lambda function (serves the web page and the API) -> DynamoDB (users, sessions, devices with TTL)
and private S3 buckets (photos, reports, quarantined uploads, and server access logs). The deployed
URL is `ApiUrl` in `cdk-outputs.json`. The layout is designed for mobile viewports from 375 to 440
points, including notch and home-indicator safe areas.

## Using the app

1. **Sign in.** Only enabled user accounts created in the users table (and optionally constrained by
   `ALLOWED_USERNAMES` at deploy time) can sign in. Usernames are not published in source control,
   and there is no public sign-up. Users can sign in with a strong password (plus a 6-digit TOTP
   authenticator code when enabled) or a phishing-resistant WebAuthn passkey. Each sign-in starts a
   new 60-minute experiment on `/experiment`, shown with an 8-digit experiment number (the UUID
   stays the storage key). Only one active session is allowed per user at a time. When the time is
   up the report is created automatically; the previous experiment's PDF can also be downloaded after
   the next sign-in. Tapping **Amylase Sensor** at the top signs out (after a confirmation) and
   returns to the sign-in page.
2. **White calibration.** Take or upload a photo of plain white paper under the same light. The whole
   photo is split into a 12 x 12 grid; dark, overexposed, textured or inconsistent boxes are dropped and
   the rest are averaged and compared with 255, 255, 255. The calibration fails (overexposed, paper not
   found, too dark, not white) or warns (partial paper, near saturation, uneven light, colour tint) with
   the reason.
3. **Blank.** Photograph the blank tube right after heating and drag a box over the liquid. The box is
   split into a 6 x 6 grid; glare, black pixels and outlier boxes are ignored, and the colour is
   corrected with the white calibration.
4. **Samples.** Enter a label and optional notes, then photograph each sample tube right after
   heating. The dilution is not typed in: it will be estimated from the image by the dilution model
   (see below) and shows as "pending" until then. Each sample is compared with the blank on 13 colour
   measures (R, G, B, hue, saturation, value, CIE L\*, a\*, b\*, channel shares and Delta E), ranked
   by how clearly they separate from the blank. For R, G and B the app also gives 255 - I,
   I(blank) - I and log10(I(blank) / I).
5. **Finish.** The button unlocks once the white, the blank and at least one sample are recorded and
   uploaded. It creates the PDF: a colour summary with the measured tube colours, the method, white
   calibration, blank, one page per sample with what it was compared against, the reference curves and
   a record of every photo (indicating whether measurements were server-recomputed or client-reported).
   The completion page shows the tubes in the average colours measured in the photos, and returns to
   the sign-in page after 15 minutes.

Photos can be JPEG, PNG, HEIC/HEIF, WebP, AVIF, GIF, BMP or TIFF (up to 30 MB). The format is read from
the file's own bytes, not its name; SVG and anything else is refused.

Concentrations in U/ml are not reported yet: they need a standard curve from tubes with known amylase
amounts photographed with the same phone and light. `src/analysis/curve-fitting.ts` (linear,
4-parameter logistic and Michaelis-Menten fits, most-linear range, LOD/LOQ, inversion) is ready for
that. The spectrophotometer reference graphs are digitised in `Reference Doc/reference-data.json` and
shown in the report for comparison.

### Dilution model

The dilution of each sample will come from a model applied to its photo. The seam is ready:
`DilutionModel` in `src/analysis/dilution.ts` receives the sample's measured colours and returns the
dilution factor (e.g. `100` for 1:100) or `undefined`. It is wired in `src/handlers/app.ts`
(`dilutionModel: pendingDilutionModel`); replace that with the real model once its data is shared, and
the factor is stored with the sample and shown in the app and the PDF.

## Data

| Where                                         | What                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| DynamoDB users table                          | `username` -> scrypt hash, TOTP secret, passkey credentials, and progressive delay |
| DynamoDB sessions table                       | `sessionId` + `SESSION` (the session, with TTL) and `PHOTO#<id>` (photo analysis)  |
| DynamoDB devices table                        | `deviceKey` -> failed sign-ins, unsafe uploads and blocks per device/IP (with TTL) |
| S3 `sessions/<sessionId>/photos/<photoId>/`   | Staging upload keys (`original.<ext>`, `preview.jpg`, `analysis.json`)             |
| S3 `sessions/<sessionId>/verified/<photoId>/` | Post-scan, metadata-stripped immutable copies (`original.<ext>`, `preview.jpg`)    |
| S3 `sessions/<sessionId>/`                    | `report.pdf`, `session.json` (snapshot of the session and its photos)              |
| S3 `quarantine/<sessionId>/<photoId>/`        | Uploads that failed the security scan, with `scan.json` (who, file, findings)      |
| S3 access logs bucket                         | `photos-bucket-logs/` server access logs (90-day lifecycle retention)              |

Everything in the photos S3 bucket (photos, previews, analyses, reports, quarantined uploads) is deleted
automatically 7 days after upload (`fileRetentionDays` in `infra/lib/config/app-config.ts`, an
S3 lifecycle rule). The measurements in DynamoDB have a 90-day TTL for automatic expiry; the
downloaded PDF is the long-term copy. The tables, buckets, secrets, and log groups are retained if
the stack is deleted, and the tables have deletion protection enabled.

## Blocked devices

The app counts failed sign-ins and unsafe uploads against both the signed device cookie and the
client IP (exact IPv4 or IPv6 `/64` prefix):

- More than 5 failed sign-ins (the 6th) block the device/IP for 10 minutes.
- 3 unsafe uploads block it for 10 minutes.
- A cookie-identified device blocked for the 3rd time is blacklisted permanently.
- An IP address blocked for the 3rd time sets `pendingAdminReview: true` and requires administrator
  review before permanent blacklisting (protecting shared lab Wi-Fi or carrier NAT networks).
- Devices marked `allowed` by an administrator never get blocked, skip account login delays, and do
  not penalize shared IP addresses.

A blocked device sees a "Device blocked" page (with the minutes left) instead of the app.

Websites cannot read a device's MAC address, so a device is identified by an HMAC-SHA256 signed,
long-lived device cookie (`__Host-amylase_device`, HttpOnly). Missing or invalid signatures are
treated as cookieless, and strikes are always recorded on the IP key as well.

The block list is the devices table (`DevicesTableName` in `cdk-outputs.json`). Open it in the AWS
console: **DynamoDB -> Tables -> \<DevicesTable\> -> Explore table items**. Each item has:

| Attribute                                | Meaning                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `deviceKey`                              | `device#<cookie id>` or `ip#<address or /64>`                         |
| `status`                                 | `watch`, `blocked` (until `blockedUntil`), `blacklisted` or `allowed` |
| `pendingAdminReview`                     | Set on IP records after repeated blocks pending administrator review  |
| `lastUsername`, `usernames`              | Known usernames tried from the device (unknown inputs are not stored) |
| `deviceType`, `userAgent`                | e.g. `iPhone - Safari`, and the full browser string                   |
| `ipAddress`, `ipAddresses`, `location`   | Latest and all IP addresses; country code from CloudFront             |
| `failedAttempts`, `maliciousUploads`     | Current strike counts (reset when the device is blocked)              |
| `blockCount`, `lastReason`, `*At` fields | How often and why it was blocked, and when it was first and last seen |

- **Unblock or remove** a device: delete its item (it starts again with a clean record).
- **Ban** a device or an IP address: set `status` to `blacklisted`.
- **Always trust** a device (for example a researcher's dedicated phone): set `status` to `allowed`;
  the rules then never block it.

Security events (`login-failed`, `account-locked`, `mfa-required`, `device-blocked`,
`device-blacklisted`, `ip-review-required`, `blocked-request`, `unsafe-upload`, `signed-out`) are
written to the function's CloudWatch log group as JSON lines; search for `securityEvent`.

## Project layout

```text
src/
  analysis/       Colour maths: grid measurement, white calibration, tube regions, blank comparison, curve fitting
  auth/           Password hashing, policy, TOTP MFA, WebAuthn passkeys, session tokens, progressive delay auth
  sessions/       Session workflow (white -> blank -> samples -> finish) and repository interfaces
  storage/        DynamoDB (with UnprocessedKeys retry) and S3 implementations
  report/         PDF layout, charts and the session report
  reference/      Reference curves built from Reference Doc/reference-data.json
  security/       Signed device tracking, upload scanning, metadata stripping, dimension/PNG verification, security log
  http/           Platform-agnostic HTTP types, router, request guards and the API Gateway adapter
  routes/         One class per route
  handlers/       Lambda entry point (composition root)
  web/            Browser client (bundled with esbuild; analyses photos on a canvas)
infra/            AWS CDK app: config, constructs (Lambda, REST API, WAF, data store) and the stack
scripts/          Web build, CDK wrapper, user creation, encrypted backup/restore, signature check, smoke test
  smoke/          The smoke test's checks, browser, AWS clean-up and test data
test/             Jest tests mirroring src/ and infra/
Reference Doc/    Reference document, graphs and the digitised reference data
```

## Commands

| Command                                                   | Purpose                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `npm ci`                                                  | Install dependencies                                                                                    |
| `npm run check`                                           | Type-check, lint, format check and unit tests with coverage thresholds                                  |
| `npm run audit`                                           | Run `npm audit --audit-level=high`                                                                      |
| `npm run verify:commits`                                  | Verify GPG/SSH commit signatures on recent commits                                                      |
| `npm run synth`                                           | Synthesize the CloudFormation template                                                                  |
| `npm run deploy`                                          | Deploy `AmylaseSensorStack` and write the outputs to `cdk-outputs.json`                                 |
| `npm run redeploy`                                        | Encrypted backup, bootstrap CDK, deploy with approval prompts, and verify/restore newest backup         |
| `npm run create-user -- <username> [--reset] [--no-totp]` | Create or update an enabled user (encrypted TOTP MFA generated by default)                              |
| `npm run encrypt-secret`                                  | Encrypt a secret (`enc:v1:...`) before storing it in environment variables                              |
| `npm run smoke`                                           | End-to-end and security test using an ephemeral `smoke-<hex>` user removed during cleanup               |
| `npm run backup`                                          | Save an encrypted, HMAC-signed backup outside synced folders (`~/.amylase-sensor-backups`)              |
| `npm run restore`                                         | Verify HMAC, checksums, and decrypt newest backup into the deployed stack (never overwrites)            |
| `npm run destroy`                                         | Take an encrypted backup, then delete the stack (tables, buckets, secrets, and log groups are retained) |

The CDK commands go through `scripts/cdk.mjs`, which creates a fresh temp directory per run without
invoking a shell and uses the custom bootstrap qualifier `amylasesns`.

## Deploying and updating

Use a dedicated, least-privilege IAM deployment role (avoiding broad admin roles), keep the
repository private with branch protection and two-factor authentication enabled, sign commits, and
verify commit signatures before deploying (`npm run verify:commits`).

### Custom domain (recommended)

To give the app a fixed HTTPS address that resists phishing and supports passkeys consistently,
provide these environment variables when running `npm run deploy`:

```bash
export CUSTOM_DOMAIN_NAME=amylase.example.org
export ACM_CERTIFICATE_ARN=arn:aws:acm:us-east-1:<account>:certificate/<id>
export HOSTED_ZONE_ID=<zone-id>
export HOSTED_ZONE_NAME=example.org
```

When omitted, CDK falls back to a CloudFront distribution (`https://<id>.cloudfront.net/`).

### First-time setup

Confirm Node.js 22+ is active (`node -v`), then set your target AWS region and deploy:

```bash
export AWS_REGION=ap-southeast-2
export AWS_DEFAULT_REGION=ap-southeast-2

npm ci
npm run check
npm run verify:commits
npm run cdk -- bootstrap
npm run deploy
npm run create-user -- researcher
```

- `npm run create-user` enforces password strength (12+ characters, character diversity or 20+
  character passphrase) at a hidden prompt, encrypts a random 160-bit TOTP seed into `UsersTable`
  using the stack's `SigningSecret` from Secrets Manager, prints both the manual **Setup Key** (for
  Apple Passwords -> _Set Up Verification Code_ -> _Enter Setup Key_ or any authenticator app) and
  `otpauth://` URI, and lets you confirm a 6-digit code before finishing (`--no-totp` skips TOTP
  creation; `--reset --totp` rotates the TOTP key).
- After signing in on the web app, click **Add passkey** to save an iCloud-synced Apple Passwords /
  platform passkey to the site origin.
- On a brand-new stack, CloudFront can take 10–15 minutes to propagate before running `npm run smoke`.

### Pull latest changes, deploy changeset, and run smoke test

```bash
export AWS_REGION=ap-southeast-2
export AWS_DEFAULT_REGION=ap-southeast-2

git fetch origin
git pull --ff-only origin main
npm ci
npm run check
npm run verify:commits
npm run diff
npm run deploy
npm run smoke
```

- Keep the interactive IAM permission-change approval prompt enabled on `npm run deploy` and
  `npm run redeploy` so unexpected IAM expansions are reviewed before applying.
- `npm run smoke` creates an ephemeral `smoke-<hex>` account with a 30-minute TTL, runs all
  end-to-end and security checks against `ApiUrl` in `cdk-outputs.json`, and deletes all test
  records afterward.

## Security

- **Passwords & lockout:** Stored only as scrypt hashes; minimum 12 characters with complexity/passphrase
  rules. Login attempts are recorded atomically _before_ password verification (preventing parallel
  guess races) and trigger progressive exponential backoff delays instead of indefinite hard lockouts.
  Trusted (`allowed`) devices bypass login delays.
- **Phishing-resistant authentication & Apple Passwords integration:** Enforces 2FA on password
  sign-in via 6-digit TOTP MFA (stored AES-256-GCM encrypted in DynamoDB) and supports WebAuthn
  discoverable passkeys (`residentKey: required`, conditional UI autofill, Touch ID / Face ID /
  Apple Passwords sync, plus `.well-known/apple-appsite-association` and `.well-known/change-password`).
- **Encrypted secrets management:** Signing and origin-verification secrets live in AWS Secrets
  Manager and are resolved at cold start via `SIGNING_SECRET_ARN` / `ORIGIN_VERIFY_SECRET_ARN` (never
  stored as plaintext in Lambda environment variables). Environment variable secret inputs require
  `*_FILE`, interactive TTY input, or `enc:v1:...` ciphertexts created with `npm run encrypt-secret`.
- **Sessions:** Single active session per user (new login closes any prior active session); resetting
  or disabling a user invalidates all existing sessions immediately. Session cookies are `HttpOnly`,
  `Secure`, `SameSite=Strict` (using the `__Host-` prefix when served at `/`), and store only a
  SHA-256 hash of the secret. Sessions expire after 60 minutes.
- **Device & IP controls:** Signed `__Host-amylase_device` cookie verified with HMAC-SHA256; strikes
  are tracked on both device and normalized IP (IPv4 or IPv6 `/64`). `DynamoDbDeviceRepository`
  retries DynamoDB `UnprocessedKeys` and fails closed. IPs require administrator review before
  permanent blacklisting.
- **Uploads & privacy:** Presigned upload URLs bind both original and preview `ContentLength`. On
  completion, files are scanned for magic bytes and dangerous patterns, EXIF/XMP/IPTC/GPS metadata is
  stripped from JPEG/PNG/WebP uploads, PNG pixel grids are recomputed server-side for verification,
  clean files are written to immutable `verified/` keys, and staging upload keys are deleted so
  upload URLs cannot swap files post-scan. Unsafe files move to `quarantine/`. Amazon GuardDuty
  Malware Protection for S3 can be attached to the bucket for full antivirus scanning.
- **WAF, headers & logging:** Stack-owned AWS WAFv2 WebACL with per-IP rate limiting and AWS Managed
  Rule Groups (`AWSManagedRulesCommonRuleSet`, `AWSManagedRulesKnownBadInputsRuleSet`), Lambda
  concurrency cap (`10`), API Gateway access logs, S3 server access logs, and retained CloudWatch log
  groups. Static assets include `Content-Security-Policy: default-src 'none'; sandbox` and use an
  allow-list `Map`. Unknown failed login usernames are never stored or logged.
- **Backups:** Encrypted with AES-256-GCM, verified via HMAC-SHA256 manifest and per-file SHA-256
  checksums before restore, stored outside synced folders, and pruned automatically after retention.

## Design

- **Single responsibility** - analysis, auth, sessions, storage, reporting, HTTP, each route and each
  construct are separate; `src/handlers/app.ts` and the stack only compose them.
- **Open/closed** - routes are registered with the `Router`; constructs are configured through props.
- **Liskov substitution** - repositories, object storage, the report builder, clock and ID generator
  are interfaces; the tests swap in in-memory fakes.
- **Interface segregation** - small interfaces (`UserRepository`, `SessionRepository`,
  `ObjectStorage`, `ReportBuilder`, `Clock`, `IdGenerator`), and `ProxyEvent` picks only the event
  fields the adapter uses.
- **Dependency inversion** - `AuthService` and `SessionService` depend on those interfaces; the AWS
  implementations are wired only in the composition root.
