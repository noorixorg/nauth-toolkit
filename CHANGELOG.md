# Changelog

All notable changes to nauth-toolkit will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.8.7] - 2026-12-19

### Security

- **Account takeover through social auto-link.** Affects apps with `autoLink: true` on any social provider. Upgrade, or set `autoLink: false` until you can.
  - Someone could sign up with another person's email, or change their own account to it, and leave it unverified. When the real owner used social login, the accounts were linked and the old password, phone, MFA and sessions kept working. These are now removed when the email's owner is proven.
  - A social login was linked to an account with a verified email even when the provider had not verified the email. Linking now always requires a provider-verified email.
  - **Action required:** accounts linked before this release are not cleaned up. The [v0.8.7 changelog](https://nauth.dev/changelog/v0.8.7) has queries to find the ones to review.
- **Verification codes could be guessed without limit.** Email, SMS and MFA codes had no working attempt limit, and password reset codes lost theirs under concurrent requests. Each code now allows `maxAttempts` wrong guesses (default 3). See [rate limiting](https://nauth.dev/docs/guides/rate-limiting).
- **A code could verify an address it was never sent to.** After the account's email or phone changed, a code sent to the old address still marked the new one verified. Codes now only verify the address they were sent to.
- **Rotated refresh tokens kept working** until they expired. An old token is now refused after `jwt.refreshToken.rotationGracePeriod` (default 30 seconds), and revokes the session when `reuseDetection` is on. See [token rotation](https://nauth.dev/docs/concepts/token-management#token-rotation).
- **MFA codes could be guessed across sign-ins.** A sign-in allowed three wrong codes, but nothing counted them across sign-ins, so a known password was enough to keep guessing an authenticator code. After `mfa.maxAttemptsPerUser` failures (default 10) within `mfa.attemptWindow` (default one hour), verification is refused with `VERIFY_TOO_MANY_ATTEMPTS`. See [verification attempts](https://nauth.dev/docs/concepts/configuration#verification-attempts).
- **NestJS: CSRF protection did nothing unless `security.csrf` was set.** It is now on by default with `cookies` or `hybrid` delivery, as it already was in Express and Fastify. See [CsrfGuard](https://nauth.dev/docs/api/nestjs/guards/csrf-guard).
- **A social login was signed in with an email its provider had not verified**, even where the app requires verified emails. It now returns `VERIFY_EMAIL` first.
- **The shipped refresh route handed the httpOnly refresh cookie's tokens back in the response body** on JSON routes in `hybrid` delivery. It now reads the cookie only where tokens go back as cookies.
- **Requests already running when an account was claimed, or its sessions revoked, still went through**, and could leave an API key, password, phone, MFA device, linked login or session behind. Credential writes now re-check the caller's session as they are written, and a sign-in is withdrawn if the account changed under it.
- **Facebook native login accepted a token issued to another app.** Affects apps that verify Facebook access tokens from a mobile client.
- **`AuthService.updateUserAttributes()` could edit another account** when given an unfiltered request body containing `sub`. The shipped routes were not affected.
- Also fixed: API keys and OpenID Connect sessions of a disabled user kept working; a device remembered before MFA was enrolled or before a password reset still skipped MFA; a login or password change already in progress survived a password reset or account claim.

### Fixed

- Backup codes never verified and password history was not enforced on PostgreSQL. Codes already issued work after upgrading; no migration is needed.

### Changed

- Users who signed up with a password, never verified their email, then use social login must set their password, phone and MFA again. Accounts with a verified email link as before. See [account linking](https://nauth.dev/docs/guides/social/how-social-login-works#account-linking).
- Three wrong codes end a challenge with `CHALLENGE_MAX_ATTEMPTS` and the user signs in again. This limit was documented but did not apply to email or SMS codes.
- Changing or resetting a password, or enrolling MFA for the first time, means remembered devices pass MFA once more.
- **NestJS with `cookies` or `hybrid` delivery and no `security.csrf` block:** responses now set a `nauth_csrf_token` cookie and authenticated writes need the `x-csrf-token` header (without it: `401 AUTH_CSRF_TOKEN_MISSING`). The client SDK sends it already. A frontend on a different site from the API cannot read that cookie: set `security.csrf: { enabled: false }` there.
- Social login no longer skips email verification. When `signup.verificationMethod` is `'email'` or `'both'`, a sign-in returns `VERIFY_EMAIL` if the account's email is unverified: the provider did not verify it, or the user changed it afterwards and never confirmed it. Provider-verified emails, Apple relay addresses included, are unaffected. See [challenges after social login](https://nauth.dev/docs/guides/social/how-social-login-works#challenges-after-social-login).

## [0.8.6] - 2026-12-18

### Fixed

- **Social login now matches emails case-insensitively.** Providers return emails as typed (Microsoft often sends `John.Smith@Contoso.com`), and on Postgres that missed the existing `john.smith@contoso.com` account and created a duplicate that password login, password reset and email codes could not find. Applies to Microsoft, Google, Apple and Facebook; new social users are stored with a lowercased email. See [account linking](https://nauth.dev/docs/guides/social/how-social-login-works#account-linking).
- **Social login with a taken email that cannot be auto-linked returns `SIGNUP_EMAIL_EXISTS`** instead of a misleading `SOCIAL_TOKEN_INVALID`.

**Postgres users:** check for mixed-case emails stored by earlier releases. The [v0.8.6 changelog](https://nauth.dev/changelog/v0.8.6) has the queries.

## [0.8.5] - 2026-11-30

### Fixed

- **SMS MFA setup works again on your existing verified number.** Supplying the account's own already-verified phone no longer fails with `VERIFY_ALREADY_VERIFIED`; it is treated as no change and a code is sent. See [SMS MFA](https://nauth.dev/docs/guides/mfa/sms).
- **`passwordChanged` reports `changedBy: 'admin'` when an admin sets a password directly** with `AdminAuthService.setPassword()` (it reported `reset`). See the [hook reference](https://nauth.dev/docs/api/core/hooks/password-changed-hook).
- **Email verification codes no longer fail with `RATE_LIMIT_RESEND` when they shouldn't.** The resend delay now holds back only an outstanding unused code, so signing in again at `VERIFY_EMAIL` and enrolling email MFA right after signup work; a reused code no longer counts toward `rateLimitMax`. See [rate limiting](https://nauth.dev/docs/guides/rate-limiting).
- **Email MFA setup now sends the MFA code email, not the signup verification email.** Since 0.8.4, enrolling email MFA on a verified address sent the "verify your email" template — with a clickable `?code=` link when `baseUrl` is set — and following that link consumed the code, so setup then failed. Setup now uses the `mfaEmailCode` template (no link), the same email as a login challenge. See [Email MFA](https://nauth.dev/docs/guides/mfa/email).

See the [v0.8.5 changelog](https://nauth.dev/changelog/v0.8.5) for detail.

## [0.8.4] - 2026-11-30

### Security

- **Email and SMS MFA setup could be completed without a valid code (authentication bypass).** When an account's email or phone was already verified — the normal state for most users — `setup()` auto-completed and `verifySetup()` skipped the code check, so a caller with only the password could enrol an MFA device and be issued tokens without ever receiving a code. MFA setup now **always** sends a verification code and **always** verifies it, for both providers. `setup()` returns `{ maskedEmail }` / `{ maskedPhone }` only — the `{ deviceId, autoCompleted: true }` result is removed.
  - **Impact:** any deployment using `@nauth-toolkit/mfa-email` or `@nauth-toolkit/mfa-sms`.
  - **Action required on upgrade:**
    1. Bump `@nauth-toolkit/mfa-email` and/or `@nauth-toolkit/mfa-sms` to `0.8.4` (with `@nauth-toolkit/core@0.8.4`).
    2. In your frontend, **remove any `autoCompleted` / `deviceId`-from-setup handling** and always show the code-entry step — `getSetupData`/`setup` now always returns `{ maskedEmail }` / `{ maskedPhone }` and the user must submit the emailed/texted code to finish enrolment.
    3. Expect one extra step for users enrolling email/SMS MFA right after verifying that same email/phone (e.g. forced setup at signup): they now confirm a code instead of auto-enrolling. This is intended — enrolling a factor must prove current control of it.
  - Reported by Vishal Suwalka.

### Fixed

- **`passwordChanged` hook metadata.** `changedBy` now reflects forgot-password and admin-initiated resets as `reset` / `admin` instead of `user` (it was derived from a free-text reason that missed them), and `sessionsRevoked` now counts only live sessions that were signed out rather than every stored row, including already-expired ones. Reported by Imran Ali Rashid. See [lifecycle hooks](https://nauth.dev/docs/concepts/lifecycle-hooks).

See the [v0.8.4 changelog](https://nauth.dev/changelog/v0.8.4) for detail.

## [0.8.3] - 2026-11-16

### Fixed

- **NestJS ignored `migrations.autoRun: false`.** `AuthModule` always ran migrations on boot; it now skips them like `NAuth.create()` does. See [Configuration](https://nauth.dev/docs/concepts/configuration).
- **`mfaFirstEnabled` and `mfaMethodAdded` never fired** (on any framework), so their hooks and built-in emails were silent. If you have those notifications enabled, users will start receiving them.
- **Changing the phone during SMS MFA setup now reports the SMS devices it removes:** `mfaDeviceRemoved` fires and `phoneChanged` carries `deactivatedMFADevices` and `mfaDisabled`, as a profile update already did. The same applies to `VERIFY_PHONE` phone collection. See [SMS MFA](https://nauth.dev/docs/guides/mfa/sms).

No action needed on upgrade.

See the [v0.8.3 changelog](https://nauth.dev/changelog/v0.8.3) for detail.

## [0.8.2] - 2026-09-26

### Added

- **Supply a phone number during SMS MFA setup.** An account with no phone (email-only signup, social login) can now pick SMS when `MFA_SETUP_REQUIRED` forces setup: the challenge carries `requiresPhoneCollection: 'true'`, the client passes `setupData.phoneNumber` to `challenge/setup-data` (`client.getSetupData(session, 'sms', { phoneNumber })`), and the first code verifies the number. Calling again with a different number changes it, calling again without one resends. The same works for self-service `mfa/setup-data`. Backed by a new `PhoneVerificationService.setPhoneAndSendVerification()` shared with `VERIFY_PHONE` collection. See [SMS MFA](https://nauth.dev/docs/guides/mfa/sms#forced-setup-required-enforcement).

### Fixed

- **`VERIFY_PHONE` phone collection now checks phone uniqueness** (`PHONE_EXISTS`, unless `signup.allowDuplicatePhones`) like signup and profile update already did.
- **SMS MFA `verifySetup` binds the device to the verified account phone** rather than a client-supplied number, and passes through `VERIFICATION_CODE_EXPIRED` / `VERIFICATION_TOO_MANY_ATTEMPTS` instead of reporting every failure as `VERIFICATION_CODE_INVALID`.

See the [v0.8.2 changelog](https://nauth.dev/changelog/v0.8.2) for detail.

## [0.8.1] - 2026-09-15

### Added

- **`email.timeZoneNameStyle`** controls how the timezone is named on dates rendered in emails (`{{timestampFormatted}}`): the full zone name (`Australian Eastern Standard Time`, the default), a GMT offset (`GMT+10`), or a colloquial abbreviation when the recipient's locale supports one (`AEST`). See [Configuration](https://nauth.dev/docs/concepts/configuration#email-provider).

### Fixed

- **Notification email timestamps showed no timezone at all** — e.g. `11 Sept 2026, 1:47 pm` with nothing to say whether that's the recipient's time, the server's, or UTC. Every rendered date and time now names the zone, e.g. `11 Sept 2026, 1:47 pm Australian Eastern Standard Time`.
- **Logout, "forget me", and "forget device" could leave cookies behind under a custom `cookieNamePrefix`.** Following the documented convention of a prefix that already includes its trailing separator (e.g. `myapp_`), the access, refresh, device-token, and default-named CSRF cookies were cleared under a name with an extra underscore that was never actually set (`myapp__access_token`) — so the real cookies persisted in the browser after logout. Sessions were still correctly revoked server-side; this only affected the cookies themselves, and only on Express-based deployments (Fastify was always correct).

### Changed

- **Admin-initiated password reset links now include the user's email** as an `email` query param alongside `code`, so your reset-password page can prepopulate the identifier field instead of asking the user to retype the address the code was sent to. Self-service `forgotPassword` links are unchanged. See [Admin Operations](https://nauth.dev/docs/guides/admin-operations#initiate-password-reset).

See the [v0.8.1 changelog](https://nauth.dev/changelog/v0.8.1) for detail.

## [0.8.0] - 2026-09-14

### Added

- **Microsoft Entra ID provider** (`@nauth-toolkit/social-microsoft`). Covers both populations the Microsoft identity platform serves: personal accounts, and organisational sign-in against a Microsoft 365 tenant. One `tenant` value decides which. Optional access gating on Entra app roles or security groups, enforced on every sign-in rather than only at signup. See the [Microsoft Entra ID guide](https://nauth.dev/docs/guides/social/microsoft).
- **User `timezone` and `locale`.** Optional preferences captured from the browser by the frontend SDK at signup — including through the social redirect for Google, Apple, Facebook and Microsoft — and changeable afterwards by the user or an admin. Notification emails now render dates in the recipient's own time via a new `{{timestampFormatted}}` template variable, falling back to `email.defaultTimezone` / `email.defaultLocale` and then the server. Adds two nullable columns; the migration runs automatically at startup and leaves existing rows untouched. See [Configuration](https://nauth.dev/docs/concepts/configuration#email-provider).

### Fixed

- **Express and Fastify passed two provider constructor arguments in the wrong order.** `tokenVerifier` landed in the `hookRegistry` slot and vice versa for Google, Apple and Facebook, so lifecycle hooks and native token verification were both wired to the wrong object. The NestJS modules were always correct.
- **One uninstalled social package disabled the rest.** A missing optional provider returned out of the initialisation routine entirely, so an absent `social-google` silently prevented Apple and Facebook from registering. A genuine construction failure is now reported as an error instead of "install the package".

### Changed

- **The `formatDate` email template helper renders a medium-style date** (`14 Sept 2026`) rather than `toLocaleDateString()`'s short numeric form, and accepts optional `timezone`/`locale` hash arguments. Prefer the new `{{timestampFormatted}}` variable, which is localised to the actual recipient. Only affects custom templates that call the helper.

See the [v0.8.0 changelog](https://nauth.dev/changelog/v0.8.0) for detail.

## [0.7.5] - 2026-09-13

### Fixed

- **nauth migrations connected to your database without TLS.** The isolated migration `DataSource` copied your credentials but not `ssl`, so on both Postgres and MySQL the schema run opened an unencrypted connection whatever your own pool was configured with — silently, unless the server refuses plaintext, in which case the app failed at boot with an error naming a pool you never created. `ssl` is now carried across in both the individual-parameter and connection-URL forms.
- **Two more connection options were dropped the same way**: `schema` on Postgres (nauth tables landed in the search-path default while your DataSource read them from your schema) and `socketPath` on MySQL (a socket-only consumer fell back to TCP).

See the [v0.7.5 changelog](https://nauth.dev/changelog/v0.7.5) for detail.

## [0.7.4] - 2026-09-10

### Fixed

- **`POST /auth/social/set-password` returned 500 on every NestJS deployment.** The NestJS module built `SocialAuthService` with a `null` `AuthService` to dodge a circular dependency, and the route's handler needs it — so social-only users could never set a password. Express and Fastify were unaffected. The cycle was phantom: `AuthService` declares a `socialAuthService` parameter it never reads, so the dependency now runs one way and the real instance is injected.
- **Adaptive MFA: `suspicious_activity` could never clear.** The risk assessment writes its own verdict as a `SUSPICIOUS` audit event, and the next assessment read that back as evidence. One genuinely risky sign-in pinned a user indefinitely, because every later sign-in re-derived the factor from its own previous output and refreshed the lookback window. The assessment's own event type is now excluded.
- **Adaptive MFA: `new_ip` could never fire.** The current attempt's `LOGIN_ATTEMPT` audit row is written before risk detection runs, and the IP lookup searched every event type — so it always found the row it had just written. The lookup now considers only events marking a completed login.
- **Adaptive MFA: a partial `riskWeights` silently disabled every other factor.** The config replaced the defaults rather than merging over them, so tuning one weight dropped `impossible_travel`, `new_country` and the rest to zero. `riskLevels` already merged per key; weights now match.
- **`RiskScoringService.getRiskLevel()` ignored configured thresholds**, returning levels that disagreed with the actions actually taken. It now reads `mfa.adaptive.riskLevels`.

### Changed

- **`suspicious_activity` now records why it fired.** Detection returns `{ reason, detail, windowHours }` — naming the audit row or the failure count — and logs at `warn` instead of leaving operators to guess between a real security event and three mistyped passwords.
- **Geolocation gaps are no longer silent.** Every location factor is gated on a resolved country, so a failing MaxMind database quietly reduced adaptive MFA to device-only. Startup-independent: a sign-in with no geolocation now warns that `new_country` and `impossible_travel` could not be evaluated.

## [0.7.3] - 2026-09-10

### Changed

- **Breaking: the `geoLocation.maxMind` config shape.** Where the databases come from is now a single `download` block rather than two overlapping booleans. `skipDownloads`, `autoDownloadOnStartup`, `licenseKey` and `accountId` are gone from the top level, and a stale config fails at startup naming its replacement.

  ```typescript
  maxMind: {
    dbPath: '/app/data/maxmind',
    download: { from: 'maxmind', licenseKey: '...', accountId: 123, onStartup: false },
  }
  ```

  Omit `download` entirely to load files already on disk — that replaces `skipDownloads: true`. `onStartup` replaces `autoDownloadOnStartup` and now defaults to **true**, so anything relying on the old default must set it to `false`. See the [geolocation guide](https://nauth.dev/docs/guides/geolocation).

### Added

- **Fetch the GeoIP databases from your own HTTPS mirror** with `download: { from: 'url', url, auth }`, optionally behind HTTP Basic. No MaxMind credentials are involved, which sidesteps the per-key rate limit a large container fleet exhausts when every instance downloads on boot. Accepts MaxMind's `.tar.gz` or a bare `.mmdb`, detected from the response bytes so presigned URLs work. HTTPS only — `s3://` is rejected, since no AWS SDK ships with the toolkit.
- `requireDatabaseOnStartup` aborts startup when no database could be loaded, instead of serving traffic with every lookup silently empty. On by default for a custom mirror.

### Fixed

- **Geolocation never initialised on Express or Fastify.** `NAuth.create()` never ran the init hook, so the database readers stayed empty and every lookup returned nothing; only NestJS was unaffected. Startup now awaits initialisation, so a boot-time download finishes before the first request is served.
- Startup no longer reports "No MaxMind database files found" when the files are present but fail to open — it names the real cause instead.
- Listing an edition the toolkit does not read, such as `GeoLite2-ASN`, now warns rather than silently downloading a file nothing uses.

## [0.7.2] - 2026-09-10

### Fixed

- **`client.admin.setPassword()` never worked.** The SDK posted the target user as `identifier` while the route expects `sub`, so every call through the client failed with a 400 naming a field the caller never sent. It now sends `sub`, and accepts `mustChangePassword` / `revokeSessions` so a temporary password no longer needs a second `forcePasswordChange()` call. The server side was always correct — direct HTTP against `POST /admin/set-password` was unaffected.

### Changed

Breaking, and confined to `@nauth-toolkit/client` — no server, route or config change.

- `admin.setPassword(sub, newPassword, options?)` — the first argument is now the target user's `sub` (UUID v4), not an email or username. Returns `{ success, mustChangePassword, sessionsRevoked }`.
- `admin.setMfaExemption()` returns `{ mfaExempt, mfaExemptReason, mfaExemptGrantedAt }`. The declared `{ message }` was never sent by the server, so code reading `.message` was already getting `undefined`.
- `admin.getUser()` and `admin.getUserByEmail()` return `AuthUser | null` — both answer `null` on a miss rather than throwing.
- `admin.revokeUserSession()` returns `LogoutSessionResponse`, which adds `wasCurrentSession`.

See [Admin operations](https://nauth.dev/docs/frontend-sdk/api/admin-operations) for the current signatures.

## [0.7.1] - 2026-09-09

### Removed

Unused code that never ran. Neither removal changes behaviour: nothing here was ever reachable.

- **The account-lockout notification.** The hook behind it was never invoked, so no lockout email was ever sent. Removed: `IAccountLockedHook`, `AccountLockedMetadata`, `registerAccountLocked()` / `executeAccountLocked()`, the `@AccountLockedHook()` decorator, `sendLockoutEmail()` and `sendAccountLockedEmail()` on the email provider, `TemplateType.ACCOUNT_LOCKOUT`, and the `emailNotifications.suppress.accountLockout` config key. Delete that key if your config sets it. The failed-login lockout is unaffected — it is IP-based and answers `RATE_LIMIT_LOGIN`.
- **Four audit event types that were never recorded:** `ACCOUNT_ACTIVATED`, `ACCOUNT_DEACTIVATED`, `ACCOUNT_LOCKED` and `ACCOUNT_UNLOCKED`. Account lock and unlock have always been audited as `ACCOUNT_DISABLED` and `ACCOUNT_ENABLED`.

### Added

- **Phone-change alerts.** Changing a phone number deletes the SMS MFA devices bound to the old one, and switches MFA off entirely when SMS was the last factor. The new `phoneChanged` notification tells the account owner, naming how many devices went and whether MFA is now off. The alert goes to the account **email**, not to either number — an attacker who changed the number no longer controls the old one. Enable with `emailNotifications.suppress.phoneChanged: false`; also available as `IPhoneChangedHook` and the `@PhoneChangedHook()` decorator. See [the notifications guide](https://nauth.dev/docs/concepts/notifications).

### Fixed

- **MFA device removal during a contact change now fires `mfaDeviceRemoved`.** Deleting SMS or email MFA devices as a side effect of a phone or email change only ever reached the audit table, so with the notification enabled the owner still heard nothing. Anyone holding a session could strip an account's second factor silently.
- **`deactivatedMFADevices` on `EmailChangedMetadata` is now populated.** The field was always declared and never set, so it reached every consumer hook as `undefined`.
- **Password reset no longer dead-ends on a disabled account.** Requesting a reset sent a code, and confirming it reported success, while login stayed blocked. The request is now skipped (still without revealing that the account exists) and confirmation answers `ACCOUNT_LOCKED`, checked only after the reset code is verified so the lock is never disclosed to someone without it.

### Documentation

- **New [Environment Cheat Sheet](https://nauth.dev/docs/guides/environment-cheat-sheet)** — the working `secure` / `sameSite` / `domain`, CORS, CSRF, passkey `rpId` and social callback values for four deployment topologies, plus a symptom-to-cause table.
- **Corrected `disableUser` documentation.** The API reference showed `"isActive": false` in the disable response; that value is never produced. `disableUser` sets `isLocked` and leaves `isActive` untouched. `isActive` is enforced at login but no route or service method ever writes it — check any code branching on it in that response.
- **The NestJS hook decorators are exported after all.** Seven decorator pages told readers the decorator was missing from the package entry point and to register hooks manually via `HookRegistryService`. All eleven decorators are exported; `@EmailChangedHook()` and friends work as documented in their own examples.

## [0.7.0] - 2026-09-07

### Security

- **Several security fixes across the core, the NestJS adapter and the Angular client. Upgrading to this version is strongly recommended.**

### Upgrade notes

Four things to check before deploying. The first two fail quietly — nothing errors, the behaviour just degrades.

- **Configure trust proxy if you run behind a reverse proxy or load balancer.** The client IP now comes from the framework-resolved `req.ip` rather than a raw `X-Forwarded-For` header. Unconfigured, `req.ip` is the socket peer — so behind a proxy every request appears to come from the proxy's IP, and anything keyed on client IP (account lockout, adaptive-MFA risk and IP-scoped blocks, geolocation, audit) pools all users together. Set Express `trust proxy` / Fastify `trustProxy` to match your topology: `1` behind a single reverse proxy, `uniquelocal` behind AWS ELB/ALB, or an explicit CIDR list. Never `true`. Leave it unset only if nothing proxies you. See [the NestJS quick start](https://nauth.dev/docs/quick-start/nestjs).
- **Set `password.passwordReset.baseUrl` if you use the shipped forgot-password route.** That route now builds the reset link from server config only and ignores a `baseUrl` in the request body. If your frontend was supplying it, reset emails still carry the code but lose the clickable link until you configure this.
- **Express/Fastify with `apiKeys.globalAllowlist: true`:** `apiKey: 'deny'` routes are now genuinely closed to API-key callers, so a key that previously reached the API-key management or admin routes gets `403`. Use a session token for those.
- **Adaptive MFA with `blockedSignIn.scope` set to `device` or `ip`:** block records are stored under a new key. Existing blocks are not carried over; with a `blockDuration` they simply expire, but a permanent block needs re-issuing.

### Changed

- **BREAKING — reCAPTCHA now applies to the shipped `signup` and `login` routes** when `recaptcha.enabled` is `true`. If you mount the shipped route bundles, ship frontend token generation before upgrading or those two routes answer `RECAPTCHA_REQUIRED`. Hand-written controllers using `@RequireRecaptcha()` are unaffected. See [the reCAPTCHA guide](https://nauth.dev/docs/guides/recaptcha).
- **BREAKING — `retainVerification` is admin-only.** It moved to the admin DTO and is ignored on self-service profile updates. Changing an email or phone always resets its verified status.
- **BREAKING — the NestJS hook decorators no longer take a `priority` option**, and `HookDecoratorOptions` is no longer exported. It never affected execution order; order hooks via the `NAuthHooksModule.forFeature([...])` array.
- Log metadata is now redacted by key name — any key ending `token`, `secret`, `password`, `apikey`, `privatekey`, `authorization` or `cookie` is replaced with `[REDACTED]`. Adjust anything that parses those fields out of your logs.

### Added

- **MFA grace period is reported to the frontend.** Auth responses carry `mfaGracePeriod` whenever MFA setup is pending but not yet enforced, on challenge responses as well as success ones — so a signup response can drive an optional setup flow immediately. New `mfa.grace.skipForSignup` keeps onboarding frictionless by deferring the setup challenge to the next login. See [the MFA guide](https://nauth.dev/docs/guides/mfa/how-mfa-works).

### Fixed

- **The MFA grace period was ignored at login.** The login user projection omitted `createdAt`, which the grace period is calculated from, so it read as expired on every login and REQUIRED/ADAPTIVE enforcement demanded setup immediately whatever `mfa.gracePeriod` said. Social logins exempted by `mfa.requireForSocialLogin: false` no longer advertise a deadline they will never enforce.
- The OIDC provider's ESM loader no longer flakes on shared Jest workers.

## [0.6.1] - 2026-09-06

### Fixed

- **MySQL: boolean fields came back as numbers.** Boolean columns were declared `tinyint` rather than `boolean`, and TypeORM only converts the stored 1/0 back into a real boolean for the latter. Responses leaked `"isActive": 1` where the API contract promises a boolean, and any strict comparison against such a field silently failed. Postgres was unaffected throughout, which is why it went unnoticed. The stored schema is identical either way, so **no migration is required**.

  Most visibly, an MFA device's `isPreferred` was false on every device even immediately after setting a preference, so a device list could not show which method was preferred. Also restores the forced-password-change challenge, which is gated on `mustChangePassword` and so never triggered on MySQL, and administrative MFA-exemption checks.

## [0.6.0] - 2026-09-06

### Added

- **Trusted device management** — users can list the devices that skip MFA on their account and revoke them individually or all at once; administrators can do the same for any user. Previously a device could be trusted but never reviewed or untrusted. See [the guide](https://nauth.dev/docs/features/mfa).
- **The frontend SDK now covers every shipped route.** Around eighteen methods were missing, so integrators were hand-building `fetch` calls against endpoints the backend already served — session listing and single-session sign-out, setting a first password on a social-only account, listing permitted MFA methods, admin user lookup by email, attribute and verified-status updates, single-session revocation, audit queries, and administrative API keys.
- **Backup code generation is reachable over HTTP.** `client.generateBackupCodes()` shipped in the SDK but no route served it, so it returned `404`. Requires `mfa.backup.enabled`.
- **`setupMfaDevice()` accepts enrolment data.** Pass `{ phoneNumber }` or `{ emailAddress }` to enrol a destination the account does not already hold; without it the server answers `PHONE_REQUIRED`. Previously there was no way to add a first phone number through the SDK.

### Security

- **Three self-service operations no longer accept a caller-supplied user id.** `canSetPassword` had no ownership check, so any authenticated user could learn whether an arbitrary account was passwordless. All three now act on the authenticated caller.

### Fixed

- **Session lists no longer include expired sessions.** Nothing prunes expired rows, so a "signed-in devices" screen grew without bound and offered dead sessions to sign out of. Affects both the user's own list and the administrative one.
- **Dependency security updates** — `handlebars` (critical), `axios` and the AWS SDK's XML parser, across the email, SMS and social packages.

### Breaking Changes

Only direct consumers of the core services and DTOs are affected; the mounted routes and the client SDK are unchanged.

- `MFAService.getAvailableMethods(dto)` → `getAvailableMethods()`
- `SocialAuthService.canSetPassword(dto)` → `canSetPassword()`
- `SetPasswordForSocialUserDTO` no longer has `sub` — send only `password`
- `CanSetPasswordDTO` and `GetAvailableMethodsDTO` are removed; both held only `sub`, which is now taken from the authenticated context

## [0.5.0] - 2026-09-04

### Added

- **Mountable auth routes** — every auth endpoint now ships as a route bundle you mount instead of hand-writing controllers. One manifest serves NestJS, Express and Fastify; mount it twice to serve cookies to the web and JSON to mobile from one backend. `exclude` drops individual routes so you write only the ones you customise. This also reaches fifteen endpoints that previously existed as services with no route anywhere. See [the guide](https://nauth.dev/docs/guides/routes).
- **Authorization provider** — administrative operations now delegate to an `IAuthorizationProvider` you supply, enforced inside the services so one policy covers shipped routes, your own controllers and scripts alike. Denials are audited. Without a provider, behaviour is unchanged and the admin route group refuses to mount. See [the guide](https://nauth.dev/docs/concepts/authorization).
- **`runAsSystem()`** — wraps trusted work with no authenticated caller (seeds, migrations, scheduled jobs) so it bypasses the authorization provider explicitly rather than by accident.
- **OpenID Connect mounts itself** — `OIDCProviderModule` attaches the provider during module initialisation, so `main.ts` needs no OpenID Connect code. The mount selects its attach mechanism from the running HTTP driver, so the Fastify driver is supported alongside Express.

### Security

- **Do not derive authority from `user.metadata`.** That column is caller-writable through `POST /auth/signup` and `PUT /auth/profile`, so a user could grant themselves any role stored there. Authorization providers must read authority from a store the user cannot write. This is documented on the [authorization guide](https://nauth.dev/docs/concepts/authorization) and the shipped examples follow it.

### Changed

- Two route bundles requesting different token deliveries now fail at startup with a message naming the offending bundle, rather than on the first request.

## [0.4.0] - 2026-09-04

### Added

- **OpenID Connect provider** — a new optional package, `@nauth-toolkit/oidc-provider`, that turns your application into an OAuth 2.0 authorization server so other apps can offer "Sign in with your app". Your existing login runs unchanged inside the flow, challenges and MFA included. NestJS gets the interaction routes registered for you; every artifact lives in your existing storage adapter, so there are no new tables and no migrations. See [the guide](https://nauth.dev/docs/guides/oauth-provider/how-oauth-provider-works).
- **Frontend SDK support for the consent screen** — `client.oidc` (and `auth.oidc` in Angular) drives the interaction routes, remembers a pending request across the login detour, and ships an optional `oidcReturnGuard()` for apps whose own components handle navigation.
- **Audit trail for third-party sign-in** — `OIDC_LOGIN_COMPLETED`, `OIDC_CONSENT_GRANTED`, `OIDC_CONSENT_DENIED` and `OIDC_ACCESS_DENIED` record which application a user was signed into, with the requested and granted scopes. The ordinary `LOGIN_SUCCESS` cannot carry this, because the authorization request is still parked when the user signs in.
- Error codes `OIDC_INTERACTION_NOT_FOUND` (404), `OIDC_LOGIN_REQUIRED` (401) and `OIDC_ACCESS_DENIED` (403).
- **`migrations.autoRun`** (default `true`) — set it to `false` to apply migrations from a release task instead of on boot.

### Changed

- **Node.js 22 and 24 are both verified.** The declared `engines` floor stays `>=22.0.0`; CI now builds, lints and tests on both, so the floor is exercised rather than assumed.

### Fixed

- **Parallel instances no longer race on startup migrations.** Instances that boot together (ECS tasks, Kubernetes pods) each saw an empty migrations table and ran the same DDL. Migrations are now serialized behind a database-level lock — a Postgres advisory lock or a MySQL named lock — released automatically if an instance dies. Always on, nothing to configure. This mattered most on MySQL, which commits implicitly on DDL, so concurrent runs could half-apply a migration with no rollback.
- **Geolocation no longer goes missing on the instances that lose the MaxMind download race.** Previously every instance but one skipped the download and came up with no readers loaded, leaving them without geolocation until restart. Instances now wait their turn and load the database, reusing `.mmdb` files under 24 hours old.
- **Redis storage: `keys()` no longer throws.** The adapter called `SCAN` with ioredis's argument style, which node-redis v5 rejects outright, so every prefix scan failed. Affects any deployment on `@nauth-toolkit/storage-redis` with node-redis v5.

## [0.3.3] - 2026-07-05

### Fixed

- **API keys on public routes now identify the caller** — a valid key on a `@Public()` route attaches the owning user (so `@CurrentUser()` works), matching JWT optional-auth. A missing/invalid key is tolerated; protected routes stay strict (invalid key ⇒ denied, no fallback).

## [0.3.2] - 2026-07-03

### Changed

- **API keys — corrected the public API** (feature introduced in 0.3.1). Self-service `ApiKeyService` methods now resolve the acting user from the auth context instead of taking a user id, and every method takes a request DTO and returns a response DTO (validated at runtime). Admin key management now lives on `ApiKeyService` as `adminCreateKey` / `adminListKeys` / `adminUpdateKey` / `adminRevokeKey` / `adminDeleteKey` (keyed by `sub`); the `AdminAuthService` API-key wrappers were removed. Generated keys are now a plain server-generated secret — the `nauth_` prefix / embedded lookup id and the `apiKeys.keyPrefix` option were removed.

### Migration

- Self-service calls: drop the `userId` argument — identity comes from the session (e.g. `apiKeys.createKey(dto)`).
- Admin calls: use `apiKeys.adminCreateKey({ sub, … })` (and siblings) instead of `adminAuthService.createApiKeyForUser(…)`.
- Remove `apiKeys.keyPrefix` from config. The `nauth_api_keys` schema change (drop `lookupId`, unique index on `keyHash`) ships as an automatic follow-up migration — no manual step, whether you're upgrading from 0.3.1 or installing fresh.

## [0.3.1] - 2026-07-03

### Added

- **API key authentication** — long-lived keys that authenticate as their owning user, for scripts and machine-to-machine calls. Off by default; enable via the new `apiKeys` config. Adds `ApiKeyService`, admin key management on `AdminAuthService`, `@AllowApiKey()`/`@DenyApiKey()` route decorators (with `allowApiKey()`/`denyApiKey()` helpers for Express/Fastify), configurable auth header, per-key IP allowlists, mandatory config-bounded expiry, usage tracking, `API_KEY_*` error codes and audit events, and `client.apiKeys.*` in the frontend SDK. A `nauth_api_keys` table is added and migrated automatically on startup. [Guide](https://nauth.dev/docs/guides/api-keys)

### Security

- When the API-key header is present it is the only credential used — cookies/bearer are ignored, and an invalid/expired/revoked/IP-blocked key is denied with no fallback. Keys are stored hashed; the plaintext is returned only once at creation.

## [0.3.0] - 2026-06-11

### Added

- **Anonymous usage telemetry (opt-out)** — nauth-toolkit now sends a small anonymous payload at boot and once per day describing the *shape* of your configuration: token delivery mode, MFA enforcement/methods, registered provider names, package version, Node version, and framework. No PII, IP addresses, secrets, domains, or configuration values are ever collected; telemetry never runs inside a request path and adds zero startup latency. A one-time console notice is shown on first boot. **Opt out** with `NAUTH_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1`, or `telemetry: { enabled: false }`; always disabled in CI and tests. Full payload documentation: https://nauth.dev/docs/concepts/telemetry
- **`telemetry` config section** — `{ enabled?: boolean; endpoint?: string }` on `NAuthConfig`
- **`telemetryService` on `NAuthInstance`** — exposes `shutdown()` to stop the heartbeat timer (NestJS apps stop it automatically on application shutdown)

### Changed

- **Node 24 is now the recommended runtime** — CI and the example Docker images run Node 24. Node >= 22 remains the supported minimum; no action required for existing Node 22 deployments

## [0.2.7] - 2026-06-11

### Changed

- **All packages are now MIT licensed** — nauth-toolkit is open source. Every `@nauth-toolkit/*` package ships with the MIT license (previously `SEE LICENSE` with a custom license file). The source code is public at [github.com/noorixorg/nauth-toolkit](https://github.com/noorixorg/nauth-toolkit), including all example apps
- **Package READMEs link to the MIT license** — replaced the previous license link (which pointed to a page that no longer exists) with a direct link to the LICENSE file on GitHub

### Added

- **README for `@nauth-toolkit/sms-twilio`** — the npm page now documents installation and configuration for both `fromNumber` and `messagingServiceSid` setups

### Fixed

- **`@nauth-toolkit/sms-twilio` tarball slimmed down** — the package now publishes only `dist`, `LICENSE`, and `README.md` instead of the full source tree

## [0.2.6] - 2026-05-08

### Fixed

- **Social signup preserves empty-string name fields from the provider** — when a social provider returns an empty first or last name, the saved user now stores an empty string instead of treating it as missing. Applies to Google, Facebook, and Apple, on both the web (OAuth callback) and native (mobile ID-token) flows. Behavior is unchanged when the provider omits the field entirely or returns it as null — those continue to write a missing value. Pre-signup and post-signup hooks see the same preserved value

## [0.2.5] - 2026-04-17

### Added

- **Per-delivery refresh token TTL in hybrid mode** — new `hybridPolicy.cookieRefreshExpiresIn` and `hybridPolicy.jsonRefreshExpiresIn` config fields let you issue different refresh token lifetimes for cookie-delivered (web) vs JSON-delivered (mobile, workers) clients. Typical pairing: short cookie TTL (e.g. `7d`) for browsers, long JSON TTL (e.g. `90d`) for mobile. The resolved TTL drives both the refresh JWT's `exp` claim and the refresh cookie's `Max-Age`, and flows through login, refresh, and MFA/social challenge completion. Both fields are optional — unset falls back to `jwt.refreshToken.expiresIn`. Fields are only consulted when `tokenDelivery.method === 'hybrid'`
- **`JwtService` TTL override params** — `generateRefreshToken`, `generateTokenPair`, and `getRefreshTokenTTL` now accept an optional per-call TTL override. Default behavior unchanged when omitted
- **`resolveRefreshExpiresIn` utility** (`@nauth-toolkit/core`) — framework-agnostic resolver that mirrors the delivery-mode precedence used by `TokenDeliveryHandler`: route-level override (`@TokenDelivery()` decorator or `nauth.helpers.tokenDelivery()` middleware) wins, origin-based classification via `webOrigins`/`nativeOrigins` as fallback
- **E2E coverage** — new `tests/e2e/specs/hybrid-refresh-ttl.spec.ts` validates the feature end-to-end for both delivery modes: asserts the issued TTL matches config, refresh inside the window succeeds, refresh after expiry returns 401

### Fixed

- **Reuse-detection storage TTL alignment** — when a hybrid-policy TTL override is applied, the Redis used-token entry TTL (via `markRefreshTokenAsUsed`) now matches the issued JWT's lifetime instead of the global `refreshToken.expiresIn`, closing a window where the storage entry could outlive the token

## [0.2.4] - 2026-04-10

### Added

- **Twilio SMS provider** (`@nauth-toolkit/sms-twilio`) — new first-party SMS provider using the Twilio Programmable Messaging API. Supports direct phone numbers and Messaging Services. Full template engine and global variables support, matching the same pattern as the AWS SNS provider

## [0.2.3] - 2026-03-09

### Changed

- **Lazy reCAPTCHA script loading by default** — `RecaptchaService` no longer preloads the Google reCAPTCHA script at startup. The script is loaded on first `execute()` call, avoiding unnecessary network requests on pages that don't need reCAPTCHA. Set `autoLoadScript: true` to restore eager preloading
- **Removed `APP_INITIALIZER` for reCAPTCHA** — the NgModule no longer force-instantiates `RecaptchaService` at app bootstrap; it initializes naturally when injected

### Fixed

- **reCAPTCHA first-login failure** — `injectScript()` now waits for `grecaptcha.ready()` / `grecaptcha.enterprise.ready()` instead of just `script.onload`, fixing a race condition where the first `execute()` call failed because the library hadn't finished initializing
- **Docusaurus trailing slash** — set `trailingSlash: false` to prevent duplicate URLs

## [0.2.2] - 2026-03-03

### Added

- **`nauth.socialRedirect` on `NAuthInstance`** — `NAuth.create()` now constructs and returns the `SocialRedirectHandler` when any social provider is enabled. Express/Fastify consumers no longer need to import from `@nauth-toolkit/core/internal` or manually construct the handler

### Changed

- **Rewrote README files across all 20 packages** — npm landing pages now include install commands, quick-start code examples, feature lists, related package links, and documentation links
- **MySQL shown as alternative** — install commands and code examples in core and NestJS READMEs now show MySQL as a commented alternative alongside PostgreSQL
- **Fixed GitHub links** — example app links now correctly point to the public repo (`noorixorg/nauth-toolkit`)

### Removed

- **Removed internal API leak** — deleted `test.service.ts` from sample NestJS app that imported from `@nauth-toolkit/core/internal`

## [0.2.1] - 2026-02-27

### Added

- **reCAPTCHA per-action score overrides** — new `actionScores` config option allows different minimum score thresholds for each reCAPTCHA action (e.g., stricter for signup, more permissive for login)
- **reCAPTCHA startup validation** — new `validateOnStartup` config option (`'warn'` | `'error'` | `false`) probes the Google API on boot to verify credentials and connectivity before serving traffic
- **`RecaptchaProvider.validateConfig()` method** — providers can now implement optional startup validation; all three built-in providers (v2, v3, Enterprise) include validation logic
- **`RecaptchaValidationResult` interface** — structured result type for startup validation with `valid`, `message`, `hint`, and `httpStatus` fields

### Breaking Changes

- **`skipInDevelopment` removed from `RecaptchaConfig`** — reCAPTCHA enforcement is now controlled exclusively via the `@RequireRecaptcha()` decorator. Remove `skipInDevelopment` from your config and apply `@RequireRecaptcha()` to the specific endpoints that should be protected
- **`isRemembered` renamed to `isTrustedDevice`** — the `isRemembered` flag on session and login flows has been renamed to `isTrustedDevice` across all DTOs and services
- **`isPrimary` renamed to `isPreferred`** on MFA devices — MFA device management now uses `isPreferred` instead of `isPrimary` in all DTOs and service methods
- **`UserResponse` renamed to `UserResponseDTO`** — standardized DTO naming across all services and response types

## [0.2.0] - 2026-02-27

Initial public release.
