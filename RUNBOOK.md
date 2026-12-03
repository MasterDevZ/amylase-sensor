# Amylase Sensor - runbook

How to delete the app and bring it back later without losing the users, their passwords, the
experiments or the device block list. Everything below was rehearsed end to end on 2026-11-03 (see
[Rehearsing a redeploy without touching the live app](#rehearsing-a-redeploy-without-touching-the-live-app)). How the app itself works
is in [README.md](README.md).

## Current status

- **Deleted again on 2026-11-04 at about 10:00 AM IST**, after a test redeploy in which the smoke test
  passed 24/24. The address no longer works. As with every `npm run destroy`, the three tables (deletion
  protection on) and the photo bucket were kept; their names are in `cdk-outputs.json`, and they go when
  the sandbox is wiped (or see [Cleaning up leftovers](#cleaning-up-leftovers)). Apart from them, only
  `MoneyOutNextStack` and the shared `CDKToolkit` stack remain in the account: leave both alone.
- Everything needed to bring the app back is in the newest backup `backups/2026-11-04T04-27-14-391Z`. It
  was checked before the deletion and matches the 2026-11-03 backup exactly: 2 users with their password
  hashes, 25 experiment items, and 20 photo previews and reports.
- Aakriti had an experiment open when the app was first deleted on 2026-11-03. What she had recorded by
  7:25 PM IST that day is in the backup; after the redeploy it shows as her previous experiment, and its
  report can be downloaded after she signs in.
- Photos come back only while they are less than 7 days old. The test redeploy uploaded them again, so
  the newest backup dates them 4 Nov: a redeploy before 11 Nov 2026 9:52 AM IST brings them back. The
  experiments and their results always come back, but reports rebuilt after that have no photos.
- To bring it back: [Before you start](#before-you-start-every-time), then
  [Bringing the app back](#bringing-the-app-back), then send Aakriti the new address.

## At a glance

| Item        | Value                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| AWS account | `670064411838` (sandbox `is-sandbox-twentyfour`), region `us-east-1`, role `AdministratorAccess`           |
| Stack       | `AmylaseSensorStack` (CloudFormation, deployed with the AWS CDK)                                           |
| App address | `ApiUrl` in `cdk-outputs.json`. It changes with every fresh deployment                                     |
| Last known  | `https://ak3x0rtca5.execute-api.us-east-1.amazonaws.com/prod/` (offline since the 2026-11-04 deletion)     |
| Backups     | `backups/<date-time>/` in this project folder (git-ignored, synced by OneDrive); the newest folder is used |
| Tools       | Node.js 22, npm, AWS CLI v2, PowerShell                                                                    |

## App users

| User name      | Who                                         | Notes                                           |
| -------------- | ------------------------------------------- | ----------------------------------------------- |
| `aakriti`      | Aakriti - runs the experiments on her phone | Her experiment history is in every backup       |
| `smoketesting` | The automated smoke test (`npm run smoke`)  | Its test data is deleted at the end of each run |

- Only the names in `allowedUsernames` (`infra/lib/config/app-config.ts`) can sign in. To add someone,
  add the name there, deploy, then run `npm run create-user -- <name>`.
- Passwords are not written down anywhere: not in this file, not in AWS. The users table keeps only a
  scrypt hash of each password, and every backup keeps those hashes. After a redeploy the restore brings
  them back, so both users sign in with their **existing** passwords. Keep the passwords in a password
  manager.
- Forgotten password: `npm run create-user -- <name> --reset` sets a new one (at least 12 characters,
  typed at a hidden prompt).
- The smoke test needs the `smoketesting` password:
  `$env:SMOKE_TEST_PASSWORD = '<password>'; npm run smoke`.

## Settings

All settings are in the code, so every deployment gets the same ones.

| Setting                            | Value                                               | Where                                                     |
| ---------------------------------- | --------------------------------------------------- | --------------------------------------------------------- |
| Experiment length                  | 60 minutes                                          | `sessionMinutes`, `infra/lib/config/app-config.ts`        |
| Final page and its PDF link        | 15 minutes, then back to the sign-in page           | `PAGE_LIFETIME_MS`, `src/web/session-view.ts`             |
| Photos, previews and reports in S3 | Deleted 7 days after upload                         | `fileRetentionDays`, `infra/lib/config/app-config.ts`     |
| Account lock                       | 5 wrong passwords lock the account for 15 minutes   | `maxFailedAttempts`, `lockMinutes`, `src/handlers/app.ts` |
| Device block                       | 6th wrong password or 3rd unsafe upload: 10 minutes | `DEFAULT_DEVICE_RULES`, `src/security/device-access.ts`   |
| Permanent device ban               | A device's 3rd block                                | `DEFAULT_DEVICE_RULES`, `src/security/device-access.ts`   |
| Request limit                      | 10 requests a second, bursts of 20                  | `throttling`, `infra/lib/config/app-config.ts`            |
| Logs                               | Kept for 1 month                                    | `logRetention`, `infra/lib/config/app-config.ts`          |
| Dilution                           | "Pending" until the dilution model is added         | `pendingDilutionModel`, `src/analysis/dilution.ts`        |

## Before you start (every time)

1. In this folder, run `npm ci` if `node_modules` is missing. If npm answers `E401`, the corporate
   package-registry token has expired: refresh it first.
2. Get AWS credentials: AWS access portal -> the sandbox account -> `AdministratorAccess` ->
   **Access keys** -> copy the PowerShell commands into the terminal you will use. Check them with
   `aws sts get-caller-identity` (it should show account `670064411838`).
3. Never paste the credentials into chats, emails or files; they expire within hours anyway.

## Deleting the app

```powershell
npm run destroy
```

1. A backup is taken first. If it fails, nothing is deleted.
2. The CDK asks you to confirm deleting `AmylaseSensorStack`: answer `y`.

What happens:

- The web address stops working; the API, the function and its logs are deleted.
- The three tables (deletion protection on) and the photo bucket are **kept** in the account until the
  sandbox is wiped. They are a second safety net next to the local backup and cost almost nothing.
- Leave the `CDKToolkit` stack alone; it is the shared CDK set-up of the account.
- If the stack was deleted another way (for example in the CloudFormation console), run
  `npm run backup` straight away. It still works as long as the kept tables exist, that is, until the
  sandbox is wiped.

## Bringing the app back

```powershell
npm run check
npm run redeploy
```

`npm run redeploy`:

1. Backs up the old tables if they still exist (otherwise it says so and carries on).
2. Sets up the CDK in the account if needed (`cdk bootstrap`).
3. Deploys `AmylaseSensorStack` with new, empty tables and a new bucket.
4. Restores the newest backup: the users with the same passwords, every experiment, the device block
   list, and the previews and reports that are less than 7 days old. Nothing is ever overwritten, so
   `npm run restore` can be run again safely.

Then:

5. Wait until the new address works. It is served through CloudFront, which can take up to 15 minutes
   on a brand-new deployment.
6. `$env:SMOKE_TEST_PASSWORD = '<smoketesting password>'; npm run smoke` - should end with
   `24/24 checks passed, 0 failed, 0 skipped`. If only the CloudFront check fails, wait a few minutes
   and run it again. A failed check prints its reason and the checks that depend on it are skipped;
   the last check confirms that everything the test created was removed.
7. Send Aakriti the new address (printed at the end of the redeploy and saved as `ApiUrl` in
   `cdk-outputs.json`). Her user name and password stay the same; she should replace any bookmark or
   home-screen icon. Safari will not fill in her saved password on the new address the first time, so
   she types it once.

### What stays the same and what changes

| Stays the same                                        | Changes                                                                                                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| User names and passwords                              | The web address: send the new link                                                                                                  |
| Every experiment, and "previous report" after sign-in | Previews and reports older than 7 days are not restored (they would have been deleted), so their reports are rebuilt without photos |
| The look, settings and behaviour of the app           | Restored files are kept for another 7 days from the restore                                                                         |
| Blocked and banned IP addresses                       | Device blocks and trusted (`allowed`) devices belong to the old address: every phone gets a new device ID on the new one            |
|                                                       | Nobody stays signed in: everyone signs in again                                                                                     |

## Backups

- `npm run backup` takes a backup at any time; `npm run destroy` and `npm run redeploy` take one
  automatically.
- `npm run restore` restores the newest backup into the current deployment;
  `npm run restore -- backups\<folder>` restores a particular one.
- Each `backups/<date-time>/` folder holds:
  - `manifest.json` - when, which account, the old address and resource names, user names, counts and
    the list of files;
  - `users.json`, `sessions.json`, `devices.json` - the three tables, exactly as stored;
  - `files/` - photo previews and PDF reports less than 7 days old. Full-size original photos and
    quarantined (unsafe) uploads are not backed up; the app never reads them again.
- A folder without `manifest.json` is an interrupted backup and is ignored.
- The backups contain password hashes and experiment data. The folder is git-ignored; keep it in this
  OneDrive folder and do not email or share it. Old folders can be deleted; keep at least the newest.

## Rehearsing a redeploy without touching the live app

Optional. This deploys a separate copy under another name, restores the newest backup into it and
tests it. On 2026-11-03 it restored 2 users, 24 experiment items and 20 files, Aakriti's password hash
and last experiment matched the live app, and the smoke test (21 checks at the time) passed 21/21.

```powershell
$env:STACK_NAME = 'AmylaseSensorStack-Rehearsal'
$env:CDK_OUTPUTS_FILE = "$env:TEMP\rehearsal-outputs.json"
node scripts/cdk.mjs deploy --require-approval never --outputs-file $env:CDK_OUTPUTS_FILE
npx ts-node scripts/restore.ts
$env:SMOKE_TEST_PASSWORD = '<smoketesting password>'; npx ts-node scripts/smoke-test.ts
node scripts/cdk.mjs destroy --force
```

Then delete the rehearsal's kept tables and bucket (their names are in
`$env:TEMP\rehearsal-outputs.json`; the bucket starts with `amylasesensorstack-rehear-`) as in
[Cleaning up leftovers](#cleaning-up-leftovers), and finish with
`Remove-Item Env:STACK_NAME, Env:CDK_OUTPUTS_FILE` so later commands use the live stack again.

## Cleaning up leftovers

Optional. After a redeploy in an account that was not wiped, the old kept tables and bucket are still
there; their names are under `resources` in the backup's `manifest.json`. Once the new deployment works
and a backup exists, they can be removed:

```powershell
aws dynamodb update-table --table-name <old table> --no-deletion-protection-enabled
aws dynamodb delete-table --table-name <old table>
aws s3 rb s3://<old bucket> --force
```

Never delete the tables or the bucket named in the current `cdk-outputs.json`.

## Troubleshooting

| Problem                                                                             | Fix                                                                                                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ExpiredToken`, `Unable to locate credentials`                                      | Get fresh credentials (see [Before you start](#before-you-start-every-time))                                                                      |
| npm `E401`                                                                          | Refresh the corporate npm token, then `npm ci`                                                                                                    |
| `EPERM` while bundling                                                              | Normally handled (`scripts/cdk.mjs` builds in the temp folder); close programs that hold files in this folder and retry                           |
| `"--require-approval" is enabled ... TTY` during `npm run deploy`                   | The change grants new permissions. Review `npm run diff`, then run `npm run deploy -- --require-approval never`                                   |
| `cdk bootstrap` fails: `cdk-hnb659fds-assets-670064411838-us-east-1 already exists` | `CDKToolkit` was deleted but its bucket was kept: empty that bucket in the S3 console (**Empty** also removes old versions), delete it, run again |
| Smoke test: `not served through CloudFront` right after a fresh deployment          | Wait 10-15 minutes and run it again                                                                                                               |
| Smoke test shows `refused by the AWS WAF`                                           | Expected: the account's firewall stops scripts in requests before they reach the app                                                              |
| Redeploy says `No backup found`                                                     | There is no backup in `backups/`: create the users with `npm run create-user -- aakriti` and `npm run create-user -- smoketesting`                |
| Restore says `already present (kept)`                                               | Normal when run again: nothing is overwritten                                                                                                     |
| Aakriti cannot sign in                                                              | 5 wrong passwords: wait 15 minutes. Device blocked: see [Blocked devices](README.md#blocked-devices). Forgotten: reset it                         |

## Other notes

- The dilution model: when its data is ready, replace `pendingDilutionModel` in
  `src/analysis/dilution.ts` (wired in `src/handlers/app.ts`); the factor then shows in the app and the
  PDF.
- `npm run check` must pass before every deployment (types, lint, formatting and 213 unit tests).
