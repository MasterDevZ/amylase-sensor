# Amylase Sensor

A mobile web app for Aakriti's smartphone colorimetric amylase experiments. She photographs the tubes
on an iPhone (Safari), the app analyses the colours against a white-paper calibration and a blank, and
each session ends with a downloadable PDF report.

> Research measurement — not a medical diagnosis.

It runs on AWS: an edge-optimised API Gateway REST API (`prod` stage, served through CloudFront) -> one
Lambda function (serves the web page and the API) -> DynamoDB (users, sessions, devices) and a private
S3 bucket (photos, reports, quarantined uploads). The current URL is the `ApiUrl` value in
`cdk-outputs.json` (`https://<api-id>.execute-api.us-east-1.amazonaws.com/prod/`). The layout is
designed for the iPhone 13 Pro and checked on iPhone widths from 375 to 440 points (iPhone 13 mini to
iPhone 17/18 Pro Max), including the notch and home-indicator safe areas.

## Using the app

1. **Sign in.** Only the usernames in `allowedUsernames` (`infra/lib/config/app-config.ts`) can sign
   in: `aakriti`, plus `smoketesting` for the automated smoke test. There is no public sign-up and no
   password reset. Each sign-in starts a new 60-minute experiment on the `/prod/experiment` page,
   shown with an 8-digit experiment number (the UUID stays the storage key). When the time is up the
   report is created automatically and she signs in again; the previous experiment's PDF can also be
   downloaded after the next sign-in. Tapping **Amylase Sensor** at the top signs out (after a
   confirmation) and returns to the sign-in page.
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
   a record of every photo. The completion page shows the tubes in the average colours measured in the
   photos, and returns to the sign-in page after 15 minutes.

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

| Where                                       | What                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| DynamoDB users table                        | `username` -> scrypt password hash and failed sign-in lockout                  |
| DynamoDB sessions table                     | `sessionId` + `SESSION` (the session) and `PHOTO#<id>` (each photo's analysis) |
| DynamoDB devices table                      | `deviceKey` -> failed sign-ins, unsafe uploads and blocks per device (below)   |
| S3 `sessions/<sessionId>/photos/<photoId>/` | `original.<ext>`, `preview.jpg`, `analysis.json`                               |
| S3 `sessions/<sessionId>/`                  | `report.pdf`, `session.json` (snapshot of the session and its photos)          |
| S3 `quarantine/<sessionId>/<photoId>/`      | Uploads that failed the security scan, with `scan.json` (who, file, findings)  |

Everything in the S3 bucket (photos, previews, analyses, reports, quarantined uploads) is deleted
automatically 7 days after it was uploaded (`fileRetentionDays` in `infra/lib/config/app-config.ts`, an
S3 lifecycle rule). The measurements in DynamoDB are not deleted, so a previous experiment's PDF can
still be rebuilt, without its photos. The tables and the bucket are kept if the stack is deleted, and
the tables have deletion protection on. The sandbox account is wiped from time to time, so the
downloaded PDF is the long-term copy.

## Blocked devices

The app counts failed sign-ins and unsafe uploads per device:

- More than 5 failed sign-ins (the 6th) block the device for 10 minutes.
- 3 unsafe uploads block it for 10 minutes.
- A device blocked for the 3rd time is blacklisted permanently.

A blocked device sees a "Device blocked" page (with the minutes left) instead of the app.

Websites cannot read a device's MAC address, so a device is identified by a random, long-lived device
cookie (`__Host-amylase_device`, HttpOnly). A browser without one (for example a script) is tracked by
its IP address instead. A blacklisted IP address blocks every device on it.

The block list is the devices table (`DevicesTableName` in `cdk-outputs.json`). Open it in the AWS
console: **DynamoDB -> Tables -> \<DevicesTable\> -> Explore table items**. Each item has:

| Attribute                                | Meaning                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `deviceKey`                              | `device#<cookie id>` or `ip#<address>`                                |
| `status`                                 | `watch`, `blocked` (until `blockedUntil`), `blacklisted` or `allowed` |
| `lastUsername`, `usernames`              | User names tried from the device                                      |
| `deviceType`, `userAgent`                | e.g. `iPhone - Safari`, and the full browser string                   |
| `ipAddress`, `ipAddresses`, `location`   | Latest and all IP addresses; country code from CloudFront (e.g. `IN`) |
| `failedAttempts`, `maliciousUploads`     | Current strike counts (reset when the device is blocked)              |
| `blockCount`, `lastReason`, `*At` fields | How often and why it was blocked, and when it was first and last seen |

- **Unblock or remove** a device: delete its item (it starts again with a clean record).
- **Ban** a device or an IP address: set `status` to `blacklisted` (or create an item with `deviceKey`
  `ip#<address>` and `status` `blacklisted`).
- **Always trust** a device (for example Aakriti's iPhone): set `status` to `allowed`; the rules then
  never block it.

Security events (`login-failed`, `account-locked`, `device-blocked`, `device-blacklisted`,
`blocked-request`, `unsafe-upload`, `signed-out`) are written to the function's CloudWatch log group
as JSON lines; search for `securityEvent`.

## Project layout

```text
src/
  analysis/       Colour maths: grid measurement, white calibration, tube regions, blank comparison, curve fitting
  auth/           Password hashing, session tokens, sign-in and lockout
  sessions/       Session workflow (white -> blank -> samples -> finish) and repository interfaces
  storage/        DynamoDB and S3 implementations
  report/         PDF layout, charts and the session report
  reference/      Reference curves built from Reference Doc/reference-data.json
  security/       Device tracking and blocking, upload scanning, input checks, security event log
  http/           Platform-agnostic HTTP types, router, request guards and the API Gateway adapter
  routes/         One class per route
  handlers/       Lambda entry point (composition root)
  web/            Browser client (bundled with esbuild; analyses photos on a canvas)
infra/            AWS CDK app: config, constructs (Lambda, REST API, data store) and the stack
scripts/          Web build, CDK wrapper, user creation, backup/restore and the post-deployment smoke test
  smoke/          The smoke test's checks, browser, AWS clean-up and test data
test/             Jest tests mirroring src/ and infra/
Reference Doc/    Reference document, graphs and the digitised reference data
```

## Commands

| Command                                       | Purpose                                                                                                         |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `npm ci`                                      | Install dependencies                                                                                            |
| `npm run check`                               | Type-check, lint, format check and unit tests with coverage thresholds                                          |
| `npm run synth`                               | Synthesize the CloudFormation template                                                                          |
| `npm run deploy`                              | Deploy `AmylaseSensorStack` and write the outputs to `cdk-outputs.json`                                         |
| `npm run redeploy`                            | Back up anything left, bootstrap the CDK, deploy without prompts and restore the newest backup                  |
| `npm run create-user -- <username> [--reset]` | Create an allowed user, or set a new password, at a hidden prompt                                               |
| `npm run smoke`                               | End-to-end and security test of every endpoint of the deployed app as `smoketesting`; its data is removed after |
| `npm run backup`                              | Save the users, experiments, device list and recent previews/reports to `backups/`                              |
| `npm run restore`                             | Put the newest backup back into the deployed stack (never overwrites)                                           |
| `npm run destroy`                             | Back up, then delete the stack (the tables and the bucket are kept)                                             |

The CDK commands go through `scripts/cdk.mjs`, which puts the build output in the system temp folder:
OneDrive locks files in synced folders while the CDK bundles the function (`EPERM`).

## Deploying and updating from AWS CloudShell

Because this repository is public, you can push code changes to `main` from your desktop and deploy
directly from **AWS CloudShell** without storing AWS access keys on your machine. Set the region
environment variables to match your allowed AWS region (for example `ap-southeast-2`; if unset,
`infra/lib/config/app-config.ts` defaults to `us-east-1`).

### First-time setup (in CloudShell)

Open **AWS CloudShell** in your target region and confirm Node.js 22+ is active (`node -v`; install
with `nvm install 22 && nvm use 22` if CloudShell shows an older version):

```bash
export AWS_REGION=ap-southeast-2
export AWS_DEFAULT_REGION=ap-southeast-2

git clone https://github.com/MasterDevZ/amylase-sensor.git
cd amylase-sensor
npm ci
npm run check
npm run cdk -- bootstrap
npm run deploy
npm run create-user -- aakriti
npm run create-user -- smoketesting
```

- `npm run create-user` prompts for a password (minimum 12 characters).
- On a brand-new stack, the CloudFront edge in front of API Gateway can take up to 10–15 minutes to
  start serving before running `npm run smoke`.

### Pull latest changes, deploy changeset, and run smoke test

After pushing commits to `main` from your remote desktop, run these in CloudShell (`~/amylase-sensor`):

```bash
cd ~/amylase-sensor
export AWS_REGION=ap-southeast-2
export AWS_DEFAULT_REGION=ap-southeast-2

git fetch origin
git pull --ff-only origin main
npm ci
npm run check
npm run diff
npm run deploy
SMOKE_TEST_PASSWORD='<smoketesting-password>' npm run smoke
```

- `npm run deploy` updates `AmylaseSensorStack` and refreshes `cdk-outputs.json` (passing `-- --require-approval never` skips IAM confirmation prompts in `npm run deploy -- --require-approval never` if desired).
- `npm run smoke` runs all end-to-end and security checks against the live endpoint in `cdk-outputs.json` and removes the test records it created afterward.

## Deleting and redeploying

See [RUNBOOK.md](RUNBOOK.md): `npm run destroy` backs everything up before deleting, and
`npm run redeploy` brings the app back with the same users, passwords, experiments and settings. Only
the web address changes, so send Aakriti the new link.

## Security

- Passwords are stored only as scrypt hashes; 5 failed sign-ins lock the account for 15 minutes. Failed
  attempts are counted atomically in DynamoDB, so parallel guesses cannot slip past the lockout.
- Devices are blocked and blacklisted after repeated failed sign-ins or unsafe uploads (see
  [Blocked devices](#blocked-devices)); blocked devices get a 403 for every page and API call.
- Every upload is scanned on the server before it is used. The file must really be one of the allowed
  image formats (checked from its leading bytes, not its name or declared type). Its whole content,
  including EXIF/XMP metadata and comments, must not contain scripts, HTML/SVG markup, server code,
  programs, archives (embedded or appended ZIP), PDF documents or the EICAR antivirus test signature.
  Unsafe uploads are moved to `quarantine/` in S3 and not used. The user is warned that further
  attempts may lock them out, and each one counts against the device. The browser runs a quick check
  first and declares the photo's real format. This is pattern scanning, not an antivirus engine;
  Amazon GuardDuty Malware Protection for S3 can be added to the bucket for full malware scanning.
- Text fields (user name, sample label, notes, file name) refuse control characters, markup, script
  URLs and event handlers, and file names refuse paths. The page also renders all text with
  `textContent`, never as HTML.
- Signing out (tap the app name) ends the experiment on the server and clears the cookie.
- Only allow-listed usernames can sign in or use an existing sign-in, even if other user records exist
  in the table; anyone else gets the same answer as a wrong password.
- The experiment page is checked on the server: opening `/prod/experiment` (or any other page address)
  without a valid sign-in redirects to the sign-in page, and the page returns to sign-in whenever an
  API call reports that the sign-in has ended.
- The session cookie is `HttpOnly`, `Secure`, `SameSite=Strict` and scoped to the stage path; only a
  SHA-256 hash of its secret is stored. Sessions end after 60 minutes.
- Requests that change data must be same-origin JSON with a custom header (CSRF protection); bodies are
  capped at 64 KB and validated with zod schemas.
- Pages are served with a strict Content-Security-Policy (no inline scripts or styles), HSTS,
  `nosniff`, `no-referrer`, `frame-ancestors 'none'` and `X-Frame-Options: DENY`, and every response
  sets `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` to `same-origin` and a
  `Permissions-Policy` that turns off location, microphone, payment and USB access. API responses are
  never cached and send no CORS headers, so other sites cannot call the API from a browser.
- The bucket blocks all public access and enforces TLS and encryption; photos are uploaded and reports
  downloaded with short-lived presigned URLs. Upload links are bound to the content type, and the
  original photo's link is to its exact size; previews are capped at 5 MB, and the bucket's CORS rule
  accepts uploads only from this app's own origin. The function's role can delete objects only under
  `sessions/` (to move unsafe uploads into quarantine), can only write to `quarantine/`, and cannot
  delete table items or scan tables.
- Request logs record the method, path, status and client IP (never bodies, cookies or passwords).
- The API only accepts `GET` and `POST` and is throttled; the account's Firewall Manager WAF is
  attached to the stage automatically and refuses some attacks (for example script in a request)
  before they reach the app.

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

The REST API never creates the account-level API Gateway CloudWatch role (`cloudWatchRole: false`),
because that setting is shared by every API in the account.
