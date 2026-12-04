# Dime

A shared PKR ledger that keeps the balance clear and every correction traceable. Created by [Amd-zee](https://github.com/Amd-zee).

![Overview with fictional sample data](screenshots/overview.png)

This repository contains Dime's actual React frontend, Express API, PostgreSQL ledger and Android implementation, sanitized for public review and local development. The screenshots use fictional Alex/Sam data; they are not production records.

Backdated entries recalculate the balance in date order. Unpaid amounts carry across months. Either member can edit an entry, while its original reporter and every revision remain recorded. Repayments use the normal transaction form: select the person who repaid. Amounts mean the amount owed, not a bill to split automatically. Storage and calculations use integer paisa.

## Source and architecture

| Location | Implementation |
| --- | --- |
| `web/` | React, TypeScript, Vite and Emerald Vault styling |
| `src/` | Express API, opaque sessions, ledger calculations and validation |
| `migrations/`, `db/` | Seven versioned migrations, restricted grants, reset/revocation and maintenance SQL |
| `android/` | Capacitor bridge, Keystore device identity, navigation/session handling and native tests |
| `pages/` | Same-origin web API proxy with signed client-IP metadata and exact Origin checks |
| `test/`, `browser-tests/`, `scripts/` | Tests and portable local setup/build helpers |
| `demo/` | Static project explanation and separate browser-only Alex/Sam demo |
| `branding/`, `licenses/` | Original Dime assets and required third-party notices |

The production architecture uses Cloudflare Pages for the web frontend, Railway for the API, and Supabase PostgreSQL/Auth. Android talks directly to the API. This checkout contains no production endpoints, credentials, member identities or private deployment configuration. Running it never falls back to a hosted Dime service.

The two allowed account handles are represented by neutral placeholders, `MemberOne` and `MemberTwo`. Account emails are explicit server configuration; optional `VITE_MEMBER_ONE_NAME` / `VITE_MEMBER_TWO_NAME` set presentation labels at build time. Signup stays closed. Password fallback, duplicate-request protection, stale-edit checks, shared-ledger permissions and revision history remain intact.

Android fingerprint sign-in uses a device-bound Keystore signing key and fresh, single-use server challenges. Logout preserves enrollment but ends the session. Device removal and password reset revoke access. Strong biometric authorization requires a real supported phone. Android Back returns to Overview, and the 60-second away timer excludes foreground reading.

## Open the project page and browser demo

No Docker, account, database or API credentials are needed for this mode:

```sh
npm ci
npm run demo:build
npm run demo:serve
```

Open **http://127.0.0.1:3440/projects/dime/**. View demo stays on the explanation page; **http://127.0.0.1:3440/projects/dime/demo.html** also opens it directly. Source is in `demo/index.html` and `demo/src/`. The generated `demo/dist/` directory is a static site with relative asset paths, suitable for a future website subdirectory. It is not hosted by this task.

The demo starts as Alex. Switch to Sam, report or backdate an entry, review monthly carryover, edit another member's entry, inspect history and record repayments through the normal form. **Reset demo or refreshing starts over.** Fictional data stays in page memory; data operations make no network requests and use no browser persistence. Assets are bundled locally. The demo reuses the real React interface, styles and pure money helpers, with a separate in-memory ledger adapter. No Supabase, PostgreSQL or Capacitor client is included in its build.

Password login, server-enforced permissions, durable storage, device management and fingerprint verification belong to the full application. The demo account selector is not authentication.

```sh
npm run test:demo:unit
npm run test:demo:browser
```

Browser checks cover desktop and phone widths, account switching, edits/history, reporting, carryover, repayment, reset/refresh, literal text rendering, keyboard access, CSP and zero interaction network requests. Install Playwright Chromium first or select installed Edge as described below. Screenshots in this README are captured from the browser demo with fictional data.

## Run the full project locally

Prerequisites: Node.js 24 (pinned in `.node-version`), npm, Git, Docker with Compose v2. Keep ports **3400, 3410, 3420, 3430, 57732 and 57733** free. No cloud account is required.

```sh
git clone https://github.com/Amd-zee/dime-showcase.git
cd dime-showcase
npm ci
npm run dev:init
docker compose --env-file .env.local up -d --wait
npm run setup:local
npm run start:local
```

Open **http://127.0.0.1:3400**. Choose MemberOne or MemberTwo and read the matching generated `DEMO_MEMBER_ONE_PASSWORD` / `DEMO_MEMBER_TWO_PASSWORD` privately from `.env.local`. Setup generates secrets, provisions only disposable local accounts, applies migrations and seeds a small fictional ledger. Never use these fixtures with real financial data.

On PowerShell, use `npm.cmd` / `npx.cmd` if execution policy blocks the launchers. Docker uses its own `dime-source` project and volume. `docker compose --env-file .env.local down` stops it; omit `--volumes` to retain local data. Rerunning setup is idempotent. The sanitized migrations target a new local database; do not apply them as upgrades to an existing production ledger.

## Checks and builds

```sh
npm run typecheck
npm test
npm run test:proxy
npx playwright install chromium
npm run test:browser
npm run build:web
```

On Windows with Edge installed, skip the browser download and set `$env:PLAYWRIGHT_CHANNEL='msedge'` before the browser tests. API/ledger and browser suites use separate disposable databases rather than resetting the sample ledger.

For Android, install JDK 21 and Android SDK platform 36, set `JAVA_HOME` and `ANDROID_HOME`, then run `npm run android:debug`. It syncs web assets, builds the debug APK and runs JVM tests. The generated APK is `android/app/build/outputs/apk/debug/app-debug.apk`; it is not included in Git. Its debug API is local port 3400.

For an emulator: use `adb -s SERIAL reverse tcp:3400 tcp:3400` with the local server running, then install the debug APK. For automated installed-app checks, start `node --env-file=.env.local dist/scripts/android-test-server.js` in another terminal and run `npm run test:android`. Set `ANDROID_SERIAL` to select an emulator; the runner excludes physical phones. Real fingerprint success, cancellation and key invalidation remain phone-dependent checks.

The optional `npm run build:pages` packages the web assets and API proxy. The proxy fails closed until `WEB_ORIGIN`, `API_ORIGIN` (exact HTTPS origins) and a private `WEB_PROXY_SECRET` are supplied. Dockerfile is API-only. No deploy commands or signing material are included.

## Interface examples

![Report transaction in a mobile browser with fictional data](screenshots/report-transaction.png)
![Monthly statement with fictional carryover](screenshots/monthly-statement.png)
![Edit history with fictional reporter and editor](screenshots/edit-history.png)

The report screenshot is a mobile-browser capture; the others are desktop captures. These illustrate the UI using disposable fictional data.

## Rights and scope

Original code is available for viewing and local evaluation under [LICENSE](LICENSE), with Dime branding reserved. This is not an open-source license. See [third-party notices](THIRD-PARTY-NOTICES.md) for fonts, icons, Capacitor and Gradle.

Private history, real financial data, operational reports, credentials, signing keys, APKs and generated test evidence are excluded. Public-source verification is not a production-security certification.
