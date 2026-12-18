/**
 * Configuration interface for nauth-toolkit
 *
 * NOTE: This interface is validated at runtime using Zod.
 * See packages/core/src/schemas/auth-config.schema.ts for validation rules.
 *
 * The Zod schema validates:
 * - Required fields and types
 * - Cross-dependencies (e.g., email config requires emailProvider)
 * - Algorithm-specific requirements (JWT symmetric vs asymmetric)
 * - MFA enforcement modes and their requirements
 * - Social provider requirements
 * - GeoLocation MaxMind credentials
 *
 * Validation errors are caught at module initialization with clear, actionable messages.
 */

import { MFADeviceMethod } from '../enums/mfa-method.enum';
import { StorageAdapter } from './storage-adapter.interface';
import { EmailProvider, SMSProvider } from './provider.interface';
import type { RecaptchaProvider } from '@nauth-toolkit/recaptcha';

export interface NAuthConfig {
  /**
   * Database table prefix
   *
   * @default 'nauth_'
   *
   * @example
   * ```typescript
   * tablePrefix: 'myapp_', // Tables: myapp_users, myapp_sessions, etc.
   * ```
   */
  tablePrefix?: string;

  /**
   * Database migration configuration
   *
   * Migrations run automatically at startup and are safe for clustered deployments
   * (ECS/Kubernetes) with no configuration. See {@link MigrationsConfig}.
   */
  migrations?: MigrationsConfig;

  /**
   * JWT configuration
   */
  jwt: JwtConfig;

  /**
   * Signup configuration
   */
  signup?: SignupConfig;

  /**
   * Login configuration
   */
  login?: LoginConfig;

  /**
   * Password policy configuration
   */
  password?: PasswordConfig;

  /**
   * Account lockout configuration
   */
  lockout?: LockoutConfig;

  /**
   * Session configuration
   */
  session?: SessionConfig;

  /**
   * Security configuration
   */
  security?: SecurityConfig;

  /**
   * Audit logging configuration
   *
   * Controls whether authentication and security events are logged to the audit trail.
   * When disabled, audit logs are not recorded, reducing storage costs and minor performance overhead.
   *
   * WARNING: Highly recommended for production systems. Disabling audit logs reduces security observability.
   *
   * @default { enabled: true }
   *
   * @example
   * ```typescript
   * // Enable audit logs (default - recommended for production)
   * auditLogs: {
   *   enabled: true
   * }
   *
   * // Disable audit logs (minimal overhead use cases only)
   * auditLogs: {
   *   enabled: false
   * }
   * ```
   */
  auditLogs?: {
    /**
     * Enable audit logging
     * @default true
     */
    enabled?: boolean;
    /**
     * Fire-and-forget audit mode for hot paths
     * When true, audit writes won't be awaited on request path
     */
    fireAndForget?: boolean;
  };

  /**
   * Anonymous usage telemetry configuration
   *
   * nauth-toolkit collects anonymous usage data (config shape only — booleans, enums,
   * and provider names) to guide development. No personal data, IP addresses, secrets,
   * domains, or configuration values are ever collected. See
   * https://nauth.dev/docs/concepts/telemetry for the exact payload.
   *
   * Telemetry is disabled automatically when any of the following is true:
   * - `telemetry.enabled` is set to `false`
   * - the `NAUTH_TELEMETRY_DISABLED=1` environment variable is set
   * - the `DO_NOT_TRACK=1` environment variable is set
   * - running in CI (`CI=true`) or tests (`NODE_ENV=test`)
   *
   * Telemetry never runs inside a request path and never blocks startup.
   *
   * @default { enabled: true }
   *
   * @example
   * ```typescript
   * // Opt out of telemetry
   * telemetry: {
   *   enabled: false
   * }
   * ```
   */
  telemetry?: {
    /**
     * Enable anonymous usage telemetry
     * @default true
     */
    enabled?: boolean;
    /**
     * Override the telemetry endpoint (advanced; primarily for testing)
     * @default 'https://telemetry.nauth.dev/'
     */
    endpoint?: string;
  };

  /**
   * Email provider for sending verification emails, password resets, etc.
   *
   * Configure based on your needs - consumer apps choose their own env var names.
   * All values should be passed explicitly through config, not auto-loaded.
   *
   * @example
   * ```typescript
   * // Console provider (development - logs to console)
   * import { ConsoleEmailProvider } from '@nauth-toolkit/email-console';
   * emailProvider: new ConsoleEmailProvider()
   *
   * // Nodemailer with SMTP (production)
   * import { NodemailerEmailProvider } from '@nauth-toolkit/email-nodemailer';
   * emailProvider: new NodemailerEmailProvider({
   *   transport: {
   *     host: process.env.SMTP_HOST, // Your env var name
   *     port: parseInt(process.env.SMTP_PORT || '587'),
   *     secure: process.env.SMTP_SECURE === 'true',
   *     auth: {
   *       user: process.env.SMTP_USER,
   *       pass: process.env.SMTP_PASS,
   *     },
   *   },
   *   defaults: {
   *     from: process.env.EMAIL_FROM, // e.g., "My App <noreply@example.com>"
   *   },
   * })
   *
   * // Nodemailer with AWS SES SDK (production - uses IAM roles automatically)
   * import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
   * import { NodemailerEmailProvider } from '@nauth-toolkit/email-nodemailer';
   * emailProvider: new NodemailerEmailProvider({
   *   transport: {
   *     SES: {
   *       sesClient: new SESv2Client({
   *         region: process.env.AWS_REGION || 'us-east-1',
   *         // Credentials automatically discovered from IAM role on EC2/ECS/containers
   *       }),
   *       SendEmailCommand,
   *     },
   *   },
   *   defaults: {
   *     from: process.env.EMAIL_FROM, // e.g., "My App <noreply@example.com>"
   *   },
   * })
   * ```
   */
  emailProvider?: EmailProvider;

  /**
   * Email verification configuration
   */
  email?: EmailConfig;

  /**
   * Optional: SMS provider for sending phone verification codes
   * If not provided, uses ConsoleSMSProvider (logs to console)
   *
   * @example
   * ```typescript
   * // Use console provider (development)
   * smsProvider: new ConsoleSMSProvider()
   *
   * // Use Twilio provider (production)
   * smsProvider: new TwilioSMSProvider({ accountSid: '...', authToken: '...', fromNumber: '...' })
   * ```
   */
  smsProvider?: SMSProvider;

  /**
   * SMS template configuration
   *
   * Configure custom SMS templates and global variables for branding.
   * Templates are validated at startup to ensure required parameters are present.
   *
   * Note: If `email.globalVariables` contains shared branding fields (e.g., `appName`, `companyName`, `supportEmail`),
   * the framework adapters may copy those into `sms.templates.globalVariables` as defaults.
   * `sms.templates.globalVariables` always takes precedence for SMS rendering.
   *
   * @example Basic configuration with top-level branding
   * ```typescript
   * sms: {
   *   templates: {
   *     globalVariables: {
   *       appName: process.env.APP_NAME || 'My Application',
   *       companyName: process.env.COMPANY_NAME || 'My Company Inc.',
   *       supportPhone: process.env.SUPPORT_PHONE || '+1-800-123-4567',
   *     },
   *   },
   * }
   * ```
   *
   * @example Advanced configuration with custom templates
   * ```typescript
   * sms: {
   *   templates: {
   *     globalVariables: {
   *       appName: 'My App',
   *       companyName: 'My Company',
   *     },
   *     customTemplates: {
   *       verification: {
   *         content: '{{appName}}: Your verification code is {{code}}. Expires in {{expiryMinutes}} min.',
   *         // Must include: {{code}}, {{expiryMinutes}}
   *       },
   *       mfa: {
   *         contentPath: './sms-templates/mfa.txt.hbs',
   *         // Must include: {{code}}, {{expiryMinutes}}
   *       },
   *     },
   *   },
   * }
   * ```
   */
  sms?: {
    templates?: import('./sms-template.interface').SMSTemplateConfig;
  };

  /**
   * Phone verification configuration
   */
  phone?: PhoneConfig;

  /**
   * Storage adapter for transient state (rate limits, locks, token reuse tracking)
   *
   * WARNING: PRODUCTION REQUIREMENT - Storage adapter is REQUIRED for production deployments.
   *
   * Default Behavior:
   * - If not provided and storage entities are available: DatabaseStorageAdapter is used automatically
   * - If not provided and storage entities are NOT available: Configuration fails with helpful error message
   *
   * MemoryStorageAdapter is NOT safe for production:
   * - Data lost on server restart
   * - NOT shared across multiple server instances
   * - Rate limiting per-container (not global in multi-container setups)
   * - Token reuse detection fails in multi-server deployments
   *
   * Recommended: DatabaseStorageAdapter (default, uses existing TypeORM connection, no additional infrastructure)
   * Alternative: RedisStorageAdapter (for high-performance multi-server deployments)
   * Production: RedisClusterAdapter (for high-availability production clusters)
   *
   * @example
   * ```typescript
   * // Database adapter (default - uses existing TypeORM connection, no additional infrastructure)
   * import { createDatabaseStorageAdapter } from '@nauth-toolkit/nestjs';
   * storageAdapter: createDatabaseStorageAdapter()
   *
   * // Redis adapter (for high-performance multi-server deployments)
   * import { createRedisStorageAdapter } from '@nauth-toolkit/nestjs';
   * storageAdapter: createRedisStorageAdapter(process.env.REDIS_URL)
   *
   * // Redis Cluster adapter (for high-availability production deployments)
   * import { createRedisClusterAdapter } from '@nauth-toolkit/nestjs';
   * storageAdapter: createRedisClusterAdapter([
   *   { url: 'redis://redis-node-1:6379' },
   *   { url: 'redis://redis-node-2:6379' },
   *   { url: 'redis://redis-node-3:6379' },
   * ])
   *
   * // Auto-detect (uses DatabaseStorageAdapter if entities available)
   * storageAdapter: undefined
   * ```
   */
  storageAdapter?: StorageAdapter;

  /**
   * Social login configuration
   * Configure OAuth providers for social authentication
   *
   * @example
   * ```typescript
   * social: {
   *   google: {
   *     enabled: true,
   *     clientId: process.env.GOOGLE_CLIENT_ID, // Your env var name
   *     clientSecret: process.env.GOOGLE_CLIENT_SECRET,
   *     callbackUrl: 'https://myapp.com/auth/google/callback',
   *     autoLink: true,
   *     allowSignup: true
   *   },
   *   apple: {
   *     enabled: true,
   *     clientId: process.env.APPLE_CLIENT_ID, // Apple Services ID (e.g., 'com.myapp.services')
   *     // IMPORTANT: Apple requires a JWT client secret, not a static string
   *     // Easy way to generate: Use online tool at https://www.better-auth.com/docs/authentication/apple
   *     // You'll need: Team ID, Key ID (kid), Client ID, and your .p8 private key file
   *     // The JWT expires in 6 months - regenerate before expiration
   *     clientSecret: process.env.APPLE_CLIENT_SECRET, // Pre-generated JWT (required for web OAuth, not needed for native iOS)
   *     callbackUrl: 'https://myapp.com/auth/apple/callback',
   *     autoLink: true,
   *     allowSignup: true
   *   }
   * }
   * ```
   */
  social?: SocialConfig;

  /**
   * Multi-Factor Authentication (MFA) configuration
   *
   * Supports multiple MFA methods: TOTP (authenticator apps), SMS, Email, and Passkeys (WebAuthn).
   * Users can register multiple devices for redundancy.
   *
   * @example
   * ```typescript
   * mfa: {
   *   enabled: true,
   *   enforcement: 'OPTIONAL',
   *   allowedMethods: [MFAMethod.TOTP, MFAMethod.SMS, MFAMethod.EMAIL, MFAMethod.PASSKEY],
   *   issuer: 'MyApp',
   *   totp: {
   *     window: 1,
   *     stepSeconds: 30
   *   },
   *   passkey: {
   *     rpName: 'MyApp',
   *     rpId: 'myapp.com',
   *     timeout: 60000
   *   },
   *   backup: {
   *     enabled: true,
   *     codeCount: 10
   *   }
   * }
   * ```
   */
  mfa?: MFAConfig;

  /**
   * Optional: Logger configuration for nauth-toolkit internal logging
   * Compatible with NestJS LoggerService interface
   * If not provided, nauth-toolkit will be silent (no logs)
   *
   * All logs will be prefixed with "NAUTH:" for easy identification
   * PII redaction is enabled by default for security compliance
   *
   * @example
   * ```typescript
   * import { Logger } from '@nestjs/common';
   *
   * // Use NestJS built-in logger with default settings (PII redaction enabled)
   * logger: new Logger('NAuth')
   *
   * // Use custom logger with options
   * logger: {
   *   instance: new Logger('NAuth'),
   *   enablePiiRedaction: true,  // Default: true
   *   logLevel: 'debug'           // Optional: control log level
   * }
   *
   * // Disable PII redaction (for debugging - not recommended in production)
   * logger: {
   *   instance: myCustomLogger,
   *   enablePiiRedaction: false
   * }
   *
   * // No logger = silent mode (default)
   * logger: undefined
   * ```
   */
  logger?: LoggerService | NAuthLoggerConfig;

  /**
   * Token delivery configuration
   *
   * Controls how JWT tokens are delivered to clients.
   * - 'json': Return tokens in response body only (default, protocol-agnostic)
   * - 'cookies': Set tokens as httpOnly cookies only (browser web apps)
   * - 'hybrid': Strict hybrid: cookies for web origins, JSON for native; never both
   *
   * Smart defaults (non-configurable unless explicitly overridden):
   * - Cookie names: 'nauth_access_token', 'nauth_refresh_token'
   * - httpOnly: true (always)
   * - secure: true (configurable for localhost/dev)
   * - sameSite: 'strict' (configurable)
   * - path: '/' (configurable)
   *
   * @default { method: 'json' }
   *
   * @example
   * // Minimal (99% of use cases)
   * tokenDelivery: { method: 'cookies' }
   *
   * // With overrides (rare)
   * tokenDelivery: {
   *   method: 'hybrid',
   *   cookieOptions: {
   *     secure: false, // For localhost development
   *     domain: '.myapp.com', // For subdomain sharing
   *   }
   * }
   */
  tokenDelivery?: TokenDeliveryConfig;

  /**
   * Challenge configuration
   *
   * Controls challenge session behavior for authentication challenges
   * (email verification, phone verification, MFA challenges, etc.)
   *
   * @example
   * ```typescript
   * challenge: {
   *   maxAttempts: 3 // Default: 3 attempts (4th failure causes error)
   * }
   * ```
   */
  challenge?: ChallengeConfig;

  /**
   * Geolocation configuration
   *
   * Configures IP geolocation using MaxMind GeoIP2 database files.
   * Platform-agnostic - works on all platforms where Node.js runs.
   *
   * @example
   * ```typescript
   * geoLocation: {
   *   maxMind: {
   *     licenseKey: process.env.MAXMIND_LICENSE_KEY,
   *     accountId: parseInt(process.env.MAXMIND_ACCOUNT_ID || '0'),
   *     // dbPath not set = uses system temp directory
   *   }
   * }
   * ```
   */
  geoLocation?: GeoLocationConfig;

  /**
   * Email notifications configuration
   *
   * Controls which lifecycle notification emails are sent by the system.
   * All notifications default to DISABLED (opt-in) except verification/reset codes.
   *
   * Consumers can:
   * - Enable/disable optional notification emails
   * - Suppress built-in emails and implement custom hooks instead
   * - Use hooks to send notifications via custom channels (SMS, push, etc.)
   *
   * @remarks
   * **Global Kill Switch:**
   * - `enabled: false` disables ALL email notifications (including codes)
   * - Useful for development/testing environments
   *
   * **Suppression Controls:**
   * - Optional notification types can be individually suppressed
   * - Code emails (verification, password reset, admin password reset) cannot be suppressed
   * - `suppress.passwordChanged: false` enables password changed emails
   *
   * **Hook Alternative:**
   * - Consumers can suppress built-in emails and implement custom hooks
   * - Hooks provide full control over notification content and delivery
   *
   * @default
   * ```typescript
   * {
   *   enabled: true,  // Global emails enabled
   *   suppress: {
   *     // Optional notifications (all default: true = DISABLED)
   *     welcome: true,
   *     passwordChanged: true,
   *     mfaDeviceRemoved: true,
   *     adaptiveMfaRiskDetected: true,
   *     accountDisabled: true,
   *     accountEnabled: true,
   *     emailChangedOld: true,
   *     emailChangedNew: true,
   *     sessionsRevoked: true,
   *     mfaFirstEnabled: true,
   *     mfaMethodAdded: true
   *   }
   * }
   * ```
   *
   * @example Enable all lifecycle notifications
   * ```typescript
   * emailNotifications: {
   *   enabled: true,
   *   suppress: {
   *     welcome: false,                    // Enable welcome email
   *     passwordChanged: false,            // Enable password changed alert
   *     mfaDeviceRemoved: false,          // Enable MFA device removed alert
   *     adaptiveMfaRiskDetected: false,   // Enable risk detection alerts
   *     accountDisabled: false,            // Enable account disabled notification
   *     accountEnabled: false,             // Enable account enabled notification
   *     emailChangedOld: false,           // Enable email changed alert (old address)
   *     emailChangedNew: false,           // Enable email changed confirmation (new address)
   *     sessionsRevoked: false,           // Enable sessions revoked alert
   *     mfaFirstEnabled: false            // Enable MFA first enabled confirmation
   *   }
   * }
   * ```
   *
   * @example Disable all emails (development/testing)
   * ```typescript
   * emailNotifications: {
   *   enabled: false  // Kill switch - no emails sent at all
   * }
   * ```
   */
  emailNotifications?: EmailNotificationsConfig;

  /**
   * Google reCAPTCHA configuration (optional)
   *
   * Protects authentication endpoints from bot attacks using Google reCAPTCHA.
   * Supports v2 (checkbox), v3 (score-based), and Enterprise versions.
   *
   * **Where it applies.** Enabling this does not protect every endpoint. Validation
   * runs only where a route is marked as requiring it, and only `signup` and `login`
   * validate a token at all. The shipped route bundles mark both, so mounting them
   * with `enabled: true` protects those two endpoints. On hand-written routes, add
   * `nauth.helpers.requireRecaptcha()` (Express/Fastify) or `@RequireRecaptcha()`
   * (NestJS) yourself, and pass `recaptchaToken` when calling the services directly.
   *
   * **Important:** Social authentication (OAuth) endpoints are NOT protected by reCAPTCHA.
   * OAuth providers (Google, Apple, Facebook) handle their own bot protection.
   *
   * @example Protect the shipped signup and login routes
   * ```typescript
   * import { RecaptchaV3Provider } from '@nauth-toolkit/recaptcha';
   *
   * recaptcha: {
   *   enabled: true,
   *   provider: new RecaptchaV3Provider({
   *     secretKey: process.env.RECAPTCHA_SECRET_KEY!,
   *   }),
   *   minimumScore: 0.5,
   * }
   * ```
   *
   * @example Per-action score thresholds
   * ```typescript
   * recaptcha: {
   *   enabled: true,
   *   provider: new RecaptchaV3Provider({ secretKey: process.env.RECAPTCHA_SECRET_KEY! }),
   *   minimumScore: 0.5,
   *   actionScores: { login: 0.7, signup: 0.5 },
   * }
   * ```
   */
  recaptcha?: RecaptchaConfig;

  /**
   * API key authentication configuration
   *
   * When enabled, users (or admins on their behalf) can generate long-lived
   * API keys that authenticate as the owning user. Disabled by default.
   *
   * @example
   * ```typescript
   * apiKeys: {
   *   enabled: true,
   *   allowUserCreation: false, // admin-only key creation
   *   header: 'X-API-Key',
   *   maxKeysPerUser: 10,
   *   maxExpiryDays: 365,
   *   allowIndefinite: true,
   *   ipRestrictions: { enabled: true },
   * }
   * ```
   */
  apiKeys?: ApiKeyConfig;
}

/**
 * Database migration configuration
 *
 * nauth-toolkit owns its own migration table (`<tablePrefix>migrations`) and applies
 * pending migrations during {@link NAuth.create}.
 *
 * @remarks
 * **Parallel starts are safe by default and need no configuration.** In a clustered
 * deployment (ECS tasks, Kubernetes pods) several instances boot at the same time and
 * would otherwise race to create the same tables. nauth-toolkit serializes the run
 * behind a database-level lock:
 * - PostgreSQL: a session-scoped advisory lock (`pg_try_advisory_lock`)
 * - MySQL / MariaDB: a session-scoped named lock (`GET_LOCK`)
 *
 * Instances that lose the race wait for the winner, then re-check the migration table
 * and start with no work to do. The lock lives on a dedicated connection and the
 * database drops it if the instance dies, so a crashed task can never wedge a deploy.
 *
 * @example Apply migrations from a one-off release task instead of at boot
 * ```typescript
 * // Application containers:
 * migrations: { autoRun: false }
 * // Release task: run the TypeORM CLI, or boot once with autoRun left on.
 * ```
 */
export interface MigrationsConfig {
  /**
   * Automatically apply pending nauth-toolkit migrations during `NAuth.create()`.
   *
   * Set to `false` when migrations are applied out-of-band (for example an ECS
   * one-off task or a Kubernetes Job that runs before the new task set rolls out).
   * Application instances then start without touching the schema.
   *
   * @default true
   */
  autoRun?: boolean;
}

/**
 * API key authentication configuration
 */
export interface ApiKeyConfig {
  /**
   * Enable API key authentication
   *
   * @default false
   */
  enabled?: boolean;

  /**
   * Allow end users to create their own API keys
   *
   * When false, only the admin API can create keys (on behalf of a user).
   * When true, authenticated users can create and manage their own keys.
   *
   * @default false
   */
  allowUserCreation?: boolean;

  /**
   * HTTP header carrying the API key
   *
   * When this header is present on a request, it is the ONLY credential
   * considered — cookies and bearer tokens are ignored. Header lookup is
   * case-insensitive.
   *
   * @default 'X-API-Key'
   */
  header?: string;

  /**
   * Maximum number of active keys per user
   *
   * @default 10
   */
  maxKeysPerUser?: number;

  /**
   * Maximum allowed finite expiry, in days
   *
   * Caps any finite expiry supplied at creation. When unset, there is no cap.
   */
  maxExpiryDays?: number;

  /**
   * Allow creating keys that never expire
   *
   * When false, every key must be created with a finite expiry.
   *
   * @default true
   */
  allowIndefinite?: boolean;

  /**
   * Track the source IP of the most recent successful use on each key
   *
   * @default true
   */
  trackUsageIp?: boolean;

  /**
   * Minimum interval (seconds) between `lastUsedAt`/usage writes for a key
   *
   * Throttles hot-path writes so high-traffic keys don't update on every request.
   *
   * @default 60
   */
  lastUsedThrottleSeconds?: number;

  /**
   * Allow API keys to authenticate on ALL protected routes by default
   *
   * When false (default), keys only work on routes explicitly opted-in via the
   * `@AllowApiKey()` decorator (NestJS) or `allowApiKey()` marker (Express/Fastify).
   * When true, keys work everywhere the normal auth guard protects, except routes
   * that opt out via `@DenyApiKey()` / `denyApiKey()`.
   *
   * @default false
   */
  globalAllowlist?: boolean;

  /**
   * Per-key IP restriction settings
   */
  ipRestrictions?: {
    /**
     * Enable per-key IP allowlists
     *
     * @default true
     */
    enabled?: boolean;

    /**
     * Require an IP allowlist on every newly created key
     *
     * @default false
     */
    requireForNewKeys?: boolean;

    /**
     * Maximum number of IP/CIDR entries allowed per key
     *
     * @default 20
     */
    maxIpsPerKey?: number;
  };
}

/**
 * NAuth logger configuration with PII redaction options
 */
export interface NAuthLoggerConfig {
  /**
   * Logger instance (NestJS Logger, Winston, Pino, or custom)
   */
  instance: LoggerService;

  /**
   * Enable PII redaction (default: true)
   * Automatically redacts emails, IPs, tokens, phone numbers, etc.
   *
   * WARNING: Only disable for debugging in development
   */
  enablePiiRedaction?: boolean;

  /**
   * Optional: Control minimum log level
   * If not set, all log methods will be called (logger decides what to output)
   */
  logLevel?: 'error' | 'warn' | 'log' | 'debug' | 'verbose';
}

/**
 * Logger interface compatible with NestJS LoggerService
 * Supports any logger that implements these methods
 */
export interface LoggerService {
  log(message: any, ...optionalParams: any[]): any;
  error(message: any, ...optionalParams: any[]): any;
  warn(message: any, ...optionalParams: any[]): any;
  debug?(message: any, ...optionalParams: any[]): any;
  verbose?(message: any, ...optionalParams: any[]): any;
}

export interface JwtConfig {
  /**
   * JWT algorithm
   *
   * - HS256/HS384/HS512: HMAC with SHA (symmetric key, default: HS256)
   * - RS256/RS384/RS512: RSA with SHA (asymmetric key pair)
   */
  algorithm?: 'HS256' | 'HS384' | 'HS512' | 'RS256' | 'RS384' | 'RS512';

  /**
   * Access token configuration
   */
  accessToken: AccessTokenConfig;

  /**
   * Refresh token configuration
   */
  refreshToken: RefreshTokenConfig;

  /**
   * Token issuer
   */
  issuer?: string;

  /**
   * Token audience
   */
  audience?: string | string[];
}

export interface AccessTokenConfig {
  /**
   * Secret key for symmetric algorithms (HS256/HS384/HS512)
   * Base64-encoded string
   */
  secret?: string;

  /**
   * Private key for asymmetric algorithms (RS256/RS384/RS512)
   * PEM-encoded private key
   */
  privateKey?: string;

  /**
   * Public key for asymmetric algorithms (RS256/RS384/RS512)
   * PEM-encoded public key
   */
  publicKey?: string;

  /**
   * Token expiration time (e.g., '15m', '1h', 900)
   */
  expiresIn: string | number;
}

export interface RefreshTokenConfig {
  /**
   * Secret key for signing (typically uses HS256 for refresh tokens)
   * Base64-encoded string
   */
  secret: string;

  /**
   * Token expiration time (e.g., '30d', '7d')
   */
  expiresIn: string | number;

  /**
   * @deprecated Token rotation is always enabled and cannot be disabled.
   * A new refresh token is issued on every use regardless of this flag.
   * This property will be removed in a future major version.
   */
  rotation?: boolean;

  /**
   * Enable refresh token reuse detection
   *
   * When a refresh token that was already exchanged is presented again after
   * `rotationGracePeriod`, the session is revoked as well as the request refused.
   */
  reuseDetection?: boolean;

  /**
   * Seconds a refresh token stays exchangeable after it has been rotated out.
   *
   * Within this period the old token returns the same new tokens it was first exchanged
   * for, which covers two browser tabs refreshing at once and a client retrying after a
   * lost response. After it, the old token is refused. Set to `0` for no grace at all.
   *
   * @default 30
   */
  rotationGracePeriod?: number;
}

export interface SignupConfig {
  /**
   * Enable user signups
   * If false, signup endpoint will return 403 Forbidden
   *
   * Default: true
   */
  enabled?: boolean;

  /**
   * Verification method requirement
   *
   * Options:
   * - 'none': No verification required (users can login immediately)
   * - 'email': Email verification required before login (default)
   * - 'phone': Phone verification required before login
   * - 'both': BOTH email AND phone verification required
   *
   * Default: 'email'
   *
   * @example
   * ```typescript
   * // No verification (auto-activate)
   * signup: { verificationMethod: 'none' }
   *
   * // Email only (default)
   * signup: { verificationMethod: 'email' }
   *
   * // Both required
   * signup: { verificationMethod: 'both' }
   * ```
   */
  verificationMethod?: 'none' | 'email' | 'phone' | 'both';

  /**
   * Allow duplicate phone numbers
   * If true, multiple users can have the same phone number
   * Phone verification will be user-specific (requires user sub)
   *
   * Default: false
   *
   * @example
   * ```typescript
   * // Allow shared phone numbers (family accounts, etc.)
   * signup: { allowDuplicatePhones: true }
   * ```
   */
  allowDuplicatePhones?: boolean;

  /**
   * Email verification settings
   * Only relevant when verificationMethod is 'email' or 'both'
   */
  emailVerification?: {
    /**
     * Code expiry in seconds
     * @default 3600 (1 hour)
     */
    expiresIn?: number;

    /**
     * Maximum attempts to verify a single code
     * Prevents brute force attacks on verification codes
     * @default 3
     */
    maxAttempts?: number;

    /**
     * Delay between resend requests in seconds
     * Prevents users from requesting codes too frequently
     * @default 60
     */
    resendDelay?: number;

    /**
     * Maximum email verification codes per time window
     * Prevents email abuse and rate limiting
     * @default 3
     */
    rateLimitMax?: number;

    /**
     * Rate limit time window in seconds
     * The time period over which rateLimitMax applies
     * @default 3600 (1 hour)
     *
     * @example
     * ```typescript
     * // Allow 5 emails per hour
     * rateLimitMax: 5,
     * rateLimitWindow: 3600, // 1 hour
     *
     * // Allow 3 emails per 15 minutes (stricter)
     * rateLimitMax: 3,
     * rateLimitWindow: 900, // 15 minutes
     * ```
     */
    rateLimitWindow?: number;

    /**
     * Maximum verification attempts per user per time window
     * Limits how many times a user can attempt to verify their email with a code
     * @default 10
     */
    maxAttemptsPerUser?: number;

    /**
     * Maximum verification attempts per IP per time window
     * Limits how many verification attempts can be made from a single IP address
     * @default 20
     */
    maxAttemptsPerIP?: number;

    /**
     * Verification attempt rate limit window in seconds
     * The time period over which maxAttemptsPerUser and maxAttemptsPerIP apply
     * @default 3600 (1 hour)
     */
    attemptWindow?: number;

    /**
     * Base URL for email verification links
     *
     * If provided, verification emails will include a clickable link with the verification code.
     * The link format will be: `${baseUrl}?code=${code}`
     *
     * The consumer app is responsible for handling the route. Only the query parameter is appended.
     *
     * Supports both development (localhost) and production URLs:
     * - `http://localhost:4200`
     * - `https://myapp.com`
     *
     * @example "https://myapp.com"
     * @example "http://localhost:4200"
     */
    baseUrl?: string;
  };

  /**
   * Phone verification settings
   * Only relevant when verificationMethod is 'phone' or 'both'
   */
  phoneVerification?: {
    /**
     * OTP code length
     * @default 6
     */
    codeLength?: number;

    /**
     * Code expiry in seconds
     * @default 300 (5 minutes)
     */
    expiresIn?: number;

    /**
     * Maximum verification attempts per code
     * @default 3
     */
    maxAttempts?: number;

    /**
     * Delay between resend requests in seconds
     * Prevents users from requesting codes too frequently
     * @default 60
     */
    resendDelay?: number;

    /**
     * Maximum SMS verification codes per time window
     * Prevents SMS abuse and rate limiting
     * @default 3
     */
    rateLimitMax?: number;

    /**
     * Rate limit time window in seconds
     * The time period over which rateLimitMax applies
     * @default 3600 (1 hour)
     *
     * @example
     * ```typescript
     * // Allow 5 SMS codes per hour
     * rateLimitMax: 5,
     * rateLimitWindow: 3600, // 1 hour
     *
     * // Allow 3 SMS codes per 15 minutes (stricter)
     * rateLimitMax: 3,
     * rateLimitWindow: 900, // 15 minutes
     * ```
     */
    rateLimitWindow?: number;

    /**
     * Maximum verification attempts per user per time window
     * Limits how many times a user can attempt to verify their phone with a code
     * @default 10
     */
    maxAttemptsPerUser?: number;

    /**
     * Maximum verification attempts per IP per time window
     * Limits how many verification attempts can be made from a single IP address
     * @default 20
     */
    maxAttemptsPerIP?: number;

    /**
     * Verification attempt rate limit window in seconds
     * The time period over which maxAttemptsPerUser and maxAttemptsPerIP apply
     * @default 3600 (1 hour)
     */
    attemptWindow?: number;
  };
}

export interface LoginConfig {
  /**
   * Identifier type for login
   *
   * Controls which identifier types are accepted during login:
   * - 'email': Only email addresses accepted
   * - 'username': Only usernames accepted
   * - 'phone': Only phone numbers accepted
   * - 'email_or_username': Both email and username accepted (phone excluded)
   *
   * @default undefined (all types accepted: email, username, phone)
   *
   * @example
   * ```typescript
   * // Only allow email login
   * login: {
   *   identifierType: 'email'
   * }
   *
   * // Allow email or username (not phone)
   * login: {
   *   identifierType: 'email_or_username'
   * }
   * ```
   */
  identifierType?: 'email' | 'username' | 'phone' | 'email_or_username';
}

export interface PasswordConfig {
  /**
   * Minimum password length
   */
  minLength?: number;

  /**
   * Maximum password length
   */
  maxLength?: number;

  /**
   * Require uppercase letters
   */
  requireUppercase?: boolean;

  /**
   * Require lowercase letters
   */
  requireLowercase?: boolean;

  /**
   * Require numbers
   */
  requireNumbers?: boolean;

  /**
   * Require special characters
   */
  requireSpecialChars?: boolean;

  /**
   * Allowed special characters
   */
  specialChars?: string;

  /**
   * Prevent common passwords
   */
  preventCommon?: boolean;

  /**
   * Prevent username/email in password
   */
  preventUserInfo?: boolean;

  /**
   * Password history count (prevent reuse)
   */
  historyCount?: number;

  /**
   * Password expiry in days (0 = disabled)
   */
  expiryDays?: number;

  /**
   * Password reset (account recovery) configuration
   *
   * Controls forgot-password verification code behavior (delivery is handled by the
   * configured email/SMS providers).
   *
   * Note: Defaults are applied in service layer when not provided.
   */
  passwordReset?: {
    /**
     * Verification code length
     * @default 6
     */
    codeLength?: number;

    /**
     * Code expiry in seconds
     * @default 900 (15 minutes)
     */
    expiresIn?: number;

    /**
     * Maximum reset requests per time window
     * @default 3
     */
    rateLimitMax?: number;

    /**
     * Rate limit time window in seconds
     * @default 3600 (1 hour)
     */
    rateLimitWindow?: number;

    /**
     * Maximum code verification attempts per code
     * @default 3
     */
    maxAttempts?: number;

    /**
     * Base URL for password-reset links (server-controlled).
     *
     * When set, the shipped forgot-password route includes a clickable reset link in the
     * email/SMS, formed as `${baseUrl}?code=${code}`. The consumer app owns the route; only
     * the `code` query parameter is appended.
     *
     * SECURITY: this is the ONLY source of the reset-link base URL for the shipped route —
     * it is never taken from the request body, so a caller cannot point a victim's reset
     * link at an attacker host. (A custom controller may still pass a server-computed
     * `baseUrl` to `AuthService.forgotPassword` directly; see `ForgotPasswordDTO.baseUrl`.)
     *
     * If unset, the email/SMS carries the code only (no link).
     *
     * @example "https://myapp.com/reset-password"
     * @example "http://localhost:4200/auth/reset-password"
     */
    baseUrl?: string;
  };

  /**
   * Admin password reset configuration
   *
   * Controls admin-initiated password reset verification code behavior.
   * Admin resets have longer expiry (default 1 hour vs 15 min) and no rate limiting.
   *
   * Note: Defaults are applied in service layer when not provided.
   */
  adminPasswordReset?: {
    /**
     * Verification code length
     * @default 6
     */
    codeLength?: number;

    /**
     * Code expiry in seconds
     * @default 3600 (1 hour - longer than user-initiated 15 min)
     */
    expiresIn?: number;

    /**
     * Maximum code verification attempts per code
     * @default 3
     */
    maxAttempts?: number;
  };
}

export interface LockoutConfig {
  /**
   * Enable IP-based account lockout
   *
   * SECURITY: Uses IP addresses instead of user identifiers to prevent
   * attackers from locking out legitimate users by guessing their email/username.
   */
  enabled?: boolean;

  /**
   * Maximum failed login attempts per IP address
   */
  maxAttempts?: number;

  /**
   * Attempt window in seconds for counting failed login attempts.
   *
   * WHY:
   * - Prevents failed-attempt counters from accumulating indefinitely.
   * - Makes `maxAttempts` behave like "N attempts per window" (standard lockout semantics).
   *
   * @default 3600 (1 hour)
   */
  attemptWindow?: number;

  /**
   * IP lockout duration in seconds
   */
  duration?: number;

  /**
   * Reset IP counter on successful login
   */
  resetOnSuccess?: boolean;
}

export interface SessionConfig {
  /**
   * Maximum concurrent sessions per user
   */
  maxConcurrent?: number;

  /**
   * Disallow multiple concurrent sessions
   * When enabled, only one active session is allowed per user.
   * When a user logs in on a new device/session, all other sessions are automatically logged out.
   *
   * @default false
   *
   * @example
   * ```typescript
   * // Only allow one active session per user
   * session: {
   *   disallowMultipleSessions: true
   * }
   *
   * // Allow multiple sessions (default)
   * session: {
   *   disallowMultipleSessions: false
   * }
   * ```
   */
  disallowMultipleSessions?: boolean;

  /**
   * Maximum session lifetime (hard limit)
   *
   * This is the maximum duration a session can exist, regardless of refresh token activity.
   * Even if a user actively refreshes their tokens daily, after this time they must re-authenticate.
   *
   * This provides a security boundary to force periodic re-authentication, preventing
   * indefinite sessions even for very active users.
   *
   * Format: String (e.g., '30d', '7d', '90d', '5h') or number (seconds)
   * - 's' = seconds
   * - 'm' = minutes
   * - 'h' = hours
   * - 'd' = days
   *
   * @default '30d' (30 days)
   *
   * @example
   * ```typescript
   * // 30 days (default)
   * session: {
   *   maxLifetime: '30d'
   * }
   *
   * // 90 days (more lenient)
   * session: {
   *   maxLifetime: '90d'
   * }
   *
   * // 7 days (stricter)
   * session: {
   *   maxLifetime: '7d'
   * }
   *
   * // Using seconds
   * session: {
   *   maxLifetime: 2592000 // 30 days in seconds
   * }
   * ```
   */
  maxLifetime?: string | number;
}

export interface SecurityConfig {
  /**
   * Mask sensitive data in API responses
   *
   * When enabled (default), email addresses and phone numbers in challenge responses
   * are masked for security (e.g., 'u***@example.com', '***-***-1234').
   *
   * Set to false to return full email/phone in challenge responses
   *
   * @default true
   *
   * @example
   * ```typescript
   * // Enable masking (default - recommended for production)
   * security: {
   *   maskSensitiveData: true
   * }
   *
   * // Disable masking (development or internal apps)
   * security: {
   *   maskSensitiveData: false
   * }
   * ```
   */
  maskSensitiveData?: boolean;

  /**
   * CSRF Protection Configuration
   *
   * WARNING: SECURITY - CSRF protection is REQUIRED when using cookie-based token delivery
   * (tokenDelivery.method === 'cookies' or 'hybrid' with web origins).
   *
   * CSRF protection prevents Cross-Site Request Forgery attacks when tokens are stored in cookies.
   * It is on whenever tokenDelivery.method === 'cookies' or 'hybrid', with the defaults below,
   * whether or not this block is present. Set `enabled: false` to turn it off.
   * CSRF tokens are automatically generated and set as cookies on login/refresh.
   *
   * Frontend must:
   * 1. Read CSRF token from cookie (cookieName)
   * 2. Send CSRF token in request header (headerName) for state-changing requests (POST, PUT, DELETE, PATCH)
   * 3. Skip for safe methods (GET, HEAD, OPTIONS) - these don't require CSRF token
   *
   * CSRF protection is NOT required for JSON token delivery (Bearer tokens in headers are CSRF-safe).
   *
   * @example
   * ```typescript
   * // CSRF configuration (required for cookie-based token delivery)
   * security: {
   *   csrf: {
   *     cookieName: 'csrf-token',
   *     headerName: 'x-csrf-token',
   *     tokenLength: 32,
   *     excludedPaths: ['/webhook'] // Exclude webhook endpoints
   *   }
   * }
   * ```
   */
  csrf?: {
    /**
     * Turn CSRF protection off.
     *
     * Protection is on by default in cookie and hybrid delivery. Set `false` only when the
     * double-submit cookie cannot work for the deployment (typically a frontend on a different
     * site from the API, which cannot read the API's cookies) and another defence is in place,
     * such as `SameSite` cookies with a strict CORS allowlist.
     *
     * @default true
     */
    enabled?: boolean;

    /**
     * Name of the CSRF cookie
     *
     * If not provided, defaults to `${tokenDelivery.cookieNamePrefix || 'nauth_'}csrf_token`
     * (e.g., 'nauth_csrf_token' with default prefix).
     *
     * The prefix ensures consistency with other auth cookie names and avoids conflicts.
     *
     * @default `${tokenDelivery.cookieNamePrefix || 'nauth_'}csrf_token`
     */
    cookieName?: string;

    /**
     * Name of the CSRF header to check
     * Default: 'x-csrf-token'
     */
    headerName?: string;

    /**
     * Length of CSRF token in bytes
     * Default: 32 (256 bits)
     */
    tokenLength?: number;

    /**
     * Excluded paths (no CSRF check)
     * Useful for webhook endpoints or public APIs
     * Default: []
     *
     * @example
     * excludedPaths: ['/webhook', '/public-api']
     */
    excludedPaths?: string[];

    /**
     * Cookie options for CSRF token
     * Default: { secure: true, sameSite: 'strict' }. When this object is omitted altogether, the
     * NestJS adapter takes `secure`, `sameSite` and `domain` from `tokenDelivery.cookieOptions`,
     * so the frontend that receives the auth cookies can also read this one.
     *
     * Note: httpOnly is always false (hardcoded) - CSRF token must be readable by JavaScript
     */
    cookieOptions?: {
      /**
       * Secure cookies (HTTPS only)
       * Set to false for localhost development
       * @default true
       */
      secure?: boolean;
      /**
       * SameSite cookie attribute
       * - 'strict': Most secure, cookies only sent on same-site requests
       * - 'lax': Cookies sent on same-site + top-level navigation (e.g., link from Google)
       * - 'none': Cookies sent on all requests (requires secure: true)
       * @default 'strict'
       */
      sameSite?: 'strict' | 'lax' | 'none';
      /**
       * Cookie domain (for subdomain sharing)
       * @example '.example.com' to share across subdomains
       */
      domain?: string;
      /**
       * Cookie path
       * @default '/'
       */
      path?: string;
      /**
       * Cookie priority (Chrome 119+). High reduces eviction when storage is full.
       * @default 'high'
       */
      priority?: 'low' | 'medium' | 'high';
    };
  };
}

/**
 * Email Verification Configuration
 */

/**
 * Email Verification Configuration
 */
export interface EmailConfig {
  /**
   * Global variables available to all email templates
   *
   * This is the ONLY place to configure template globals.
   * (There is no `email.templates.globalVariables`.)
   *
   * These values are injected into the configured EmailProvider (if it supports `setGlobalVariables`)
   * and merged with per-email variables at send time.
   *
   * @example
   * ```typescript
   * email: {
   *   globalVariables: {
   *     appName: 'My Application',
   *     companyName: 'My Company Inc.',
   *     supportEmail: 'support@example.com',
   *     brandColor: '#4f46e5',
   *     logoUrl: 'https://example.com/logo.png',
   *     dashboardUrl: 'https://app.example.com/dashboard'
   *   }
   * }
   * ```
   */
  globalVariables?: import('../interfaces/template.interface').TemplateVariables;

  /**
   * Template configuration for email notifications
   *
   * Configure custom email templates and engine.
   * Templates are validated at startup to ensure required parameters are present.
   *
   * @example Custom templates with file paths
   * ```typescript
   * email: {
   *   globalVariables: {
   *     appName: 'My App',
   *     supportEmail: 'support@myapp.com'
   *   },
   *   templates: {
   *     customTemplates: {
   *       verification: {
   *         htmlPath: './email-templates/verification.html.hbs',
   *         textPath: './email-templates/verification.text.hbs'
   *         // Must include: {{code}}, {{link}}, {{expiryMinutes}}
   *       },
   *       welcome: {
   *         htmlPath: './email-templates/welcome.html.hbs'
   *         // No required params
   *       }
   *     }
   *   }
   * }
   * ```
   *
   * @example Custom templates with inline content
   * ```typescript
   * email: {
   *   templates: {
   *     customTemplates: {
   *       welcome: {
   *         subject: 'Welcome to {{appName}}!',
   *         html: `
   *           <h1>Hello {{firstName}}!</h1>
   *           <p>Welcome to {{appName}}!</p>
   *         `,
   *         text: 'Hello {{firstName}}! Welcome to {{appName}}!'
   *       }
   *     }
   *   }
   * }
   * ```
   */
  templates?: import('../interfaces/template.interface').TemplateConfig;

  /**
   * Fallback IANA timezone for dates rendered in emails
   *
   * Used when the recipient has no `timezone` of their own. When this is unset too, the
   * host's timezone is used, and `UTC` as a last resort.
   *
   * Set this when your servers run in UTC but your users are concentrated in one region —
   * it makes dates readable for users who have never set a preference.
   *
   * @example
   * defaultTimezone: 'Europe/Dublin'
   */
  defaultTimezone?: string;

  /**
   * Fallback BCP 47 locale for dates rendered in emails
   *
   * Used when the recipient has no `locale` of their own. When this is unset too, the
   * host's locale is used, and `en-US` as a last resort.
   *
   * Controls date *formatting* only — email body text is not translated.
   *
   * @example
   * defaultLocale: 'en-GB'
   */
  defaultLocale?: string;

  /**
   * How the timezone is named on dates+times rendered in emails (e.g. `{{timestampFormatted}}`)
   *
   * These are the styles `Intl.DateTimeFormat` supports (example output for
   * `Australia/Sydney`, recipient locale `en-AU`):
   *
   * - `'long'` (default) — full zone name: `Australian Eastern Standard Time`
   * - `'short'` — colloquial abbreviation when the recipient's own locale "owns" the zone
   *   (`AEST` for `en-AU`), otherwise a generic offset (`GMT+10` for e.g. `en-US`)
   * - `'shortOffset'` — always a generic offset: `GMT+10`
   * - `'longOffset'` — generic offset with minutes: `GMT+10:00`
   * - `'shortGeneric'` — locale-dependent short generic form, e.g. `AET` for `en-AU`
   * - `'longGeneric'` — full generic name: `Australian Eastern Time`
   *
   * `'short'`/`'shortGeneric'` are the closest native option to an abbreviation like
   * `AEST`, but only for a recipient whose `locale` matches the region their `timezone`
   * belongs to — there's no way to force a specific abbreviation regardless of locale, and
   * generally no such abbreviation is unambiguous across regions anyway (`CST` alone means
   * three different things). `'long'`/`'longOffset'`/`'longGeneric'` render the same text
   * regardless of locale, so they're the more predictable choice for a mixed audience.
   *
   * @default 'long'
   * @example
   * timeZoneNameStyle: 'short' // recipient locale 'en-AU': '11 Sept 2026, 1:47 pm AEST'
   *                            // recipient locale 'en-US': '11 Sept 2026, 1:47 pm GMT+10'
   */
  timeZoneNameStyle?: 'long' | 'short' | 'shortOffset' | 'longOffset' | 'shortGeneric' | 'longGeneric';
}

/**
 * Phone Configuration
 *
 * Note: Phone verification settings have been moved to signup.phoneVerification
 * This type is kept for backwards compatibility but is now empty
 */
export type PhoneConfig = Record<string, never>;

/**
 * Social Login Configuration
 * Configure OAuth providers for social authentication
 */
export interface SocialConfig {
  /**
   * Google OAuth configuration
   */
  google?: SocialProviderConfig;

  /**
   * Apple OAuth configuration
   */
  apple?: AppleSocialProviderConfig;

  /**
   * Facebook OAuth configuration
   */
  facebook?: SocialProviderConfig;

  /**
   * Microsoft Entra ID (Azure AD) configuration
   *
   * Serves both personal Microsoft accounts and organisational sign-in against a
   * Microsoft 365 tenant — which population is admitted depends on `tenant`.
   */
  microsoft?: MicrosoftSocialProviderConfig;

  /**
   * Redirect-first social login configuration (web)
   *
   * Used by framework adapters (e.g., NestJS) to perform backend-owned redirects:
   * - Start: backend redirects to provider
   * - Callback: backend sets cookies (or issues exchange token) and redirects to frontend
   */
  redirect?: SocialRedirectConfig;
}

/**
 * Social redirect configuration
 *
 * Defines how the backend should redirect back to the frontend after completing OAuth.
 *
 * Security:
 * - Prefer relative `returnTo` paths only
 * - If allowing absolute `returnTo`, enforce an origin allowlist to prevent open redirects
 */
export interface SocialRedirectConfig {
  /**
   * Frontend base URL used to resolve relative return paths.
   *
   * @example
   * ```typescript
   * frontendBaseUrl: 'https://app.example.com'
   * ```
   */
  frontendBaseUrl: string;

  /**
   * Whether absolute returnTo URLs are allowed.
   *
   * Default: false (relative-only).
   */
  allowAbsoluteReturnTo?: boolean;

  /**
   * Allowlist of origins permitted when allowAbsoluteReturnTo is true.
   *
   * @example
   * ```typescript
   * allowedReturnToOrigins: ['https://app.example.com', 'https://admin.example.com']
   * ```
   */
  allowedReturnToOrigins?: string[];
}

/**
 * Individual social provider configuration
 */
export interface SocialProviderConfig {
  /**
   * Enable this provider
   * @default false
   */
  enabled?: boolean;

  /**
   * OAuth client ID from the provider
   * Can be a single string or an array for multiple platforms (web, iOS, Android)
   * Required if enabled
   *
   * @example
   * Single client ID:
   * clientId: '12345.apps.googleusercontent.com'
   *
   * Multiple client IDs (mobile + web):
   * clientId: [
   *   '12345-web.apps.googleusercontent.com',     // Web
   *   '12345-ios.apps.googleusercontent.com',     // iOS
   *   '12345-android.apps.googleusercontent.com'  // Android
   * ]
   */
  clientId?: string | string[];

  /**
   * OAuth client secret from the provider
   * Required if enabled (except for Apple, which uses AppleSocialProviderConfig)
   *
   * @example
   * clientSecret: 'your-oauth-client-secret'
   */
  clientSecret?: string;

  /**
   * OAuth callback URL
   * Must match the URL registered with the provider
   *
   * @example
   * 'https://myapp.com/auth/google/callback'
   */
  callbackUrl?: string;

  /**
   * OAuth scopes to request
   * Provider-specific scopes for accessing user data
   *
   * @default ['openid', 'email', 'profile']
   */
  scopes?: string[];

  /**
   * Auto-link social accounts to existing users by verified email
   * If true, when a user signs in with social provider and their email
   * matches an existing verified user, the accounts will be automatically linked
   *
   * @default true
   */
  autoLink?: boolean;

  /**
   * Allow creating new users via social signup
   * If false, only existing users can link their social accounts
   *
   * @default true
   */
  allowSignup?: boolean;

  /**
   * Additional OAuth parameters to include in authorization URL
   *
   * Provider-specific parameters that will be appended to the OAuth authorization URL.
   * These act as defaults and can be overridden on a per-request basis.
   *
   * Common use cases:
   * - Google: Force account chooser, restrict to domain, pre-fill email
   * - Facebook: Rerequest declined permissions, customize display mode
   * - Apple: Add nonce for ID token validation
   *
   * @example Google - Always show account chooser
   * ```typescript
   * oauthParams: {
   *   prompt: 'select_account'
   * }
   * ```
   *
   * @example Google - Multiple params
   * ```typescript
   * oauthParams: {
   *   prompt: 'select_account consent',
   *   hd: 'company.com',
   *   include_granted_scopes: 'true'
   * }
   * ```
   *
   * @example Facebook - Rerequest permissions
   * ```typescript
   * oauthParams: {
   *   auth_type: 'rerequest',
   *   display: 'popup'
   * }
   * ```
   */
  oauthParams?: Record<string, string>;
}

/**
 * Apple-specific social provider configuration
 *
 * Apple Sign In requires a JWT client secret that must be generated
 * from your Apple Developer credentials. This configuration allows you to provide
 * the raw credentials, and the toolkit will automatically generate and refresh
 * the JWT client secret as needed.
 *
 * **Multi-Platform Support:**
 * Apple uses different client IDs for web vs native:
 * - Web: Service ID (e.g., 'com.yourapp')
 * - Native: App Bundle ID (e.g., 'com.yourapp.app')
 *
 * Configure BOTH IDs in `clientId` array to support cross-platform authentication.
 * The toolkit will automatically verify tokens against all configured client IDs.
 *
 * **Web OAuth Requirements:**
 * - Service ID (registered in Apple Developer Console)
 * - Team ID, Key ID, and .p8 private key for JWT client secret
 * - Callback URL matching your registered redirect URI
 *
 * **Native iOS Requirements:**
 * - App Bundle ID (from your Xcode project)
 * - No additional configuration needed (private key not required for native-only)
 *
 * @example Web only
 * ```typescript
 * apple: {
 *   enabled: true,
 *   clientId: 'com.myapp.services',  // Service ID
 *   teamId: 'ABC123DEF4',
 *   keyId: 'XYZ789ABC0',
 *   privateKeyPem: '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----',
 *   callbackUrl: 'https://myapp.com/auth/apple/callback',
 *   scopes: ['name', 'email']
 * }
 * ```
 *
 * @example Web + Native (cross-platform) - RECOMMENDED
 * ```typescript
 * apple: {
 *   enabled: true,
 *   clientId: [
 *     'com.myapp.services',  // Service ID for web OAuth (first = used for redirect URL)
 *     'com.myapp'            // App Bundle ID for native iOS/Android
 *   ],
 *   teamId: 'ABC123DEF4',
 *   keyId: 'XYZ789ABC0',
 *   privateKeyPem: '-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----',
 *   callbackUrl: 'https://myapp.com/auth/apple/callback',
 *   scopes: ['name', 'email']
 * }
 * ```
 */
export interface AppleSocialProviderConfig extends Omit<SocialProviderConfig, 'clientSecret'> {
  /**
   * Apple Developer Team ID
   * Found in your Apple Developer account under Membership
   * Required for web OAuth (not needed for native iOS apps)
   *
   * @example
   * teamId: 'ABC123DEF4'
   */
  teamId?: string;

  /**
   * Apple Key ID (kid)
   * The identifier for your .p8 private key in Apple Developer
   * Required for web OAuth (not needed for native iOS apps)
   *
   * @example
   * keyId: 'XYZ789ABC0'
   */
  keyId?: string;

  /**
   * Apple .p8 private key in PEM format
   * The contents of your .p8 private key file downloaded from Apple Developer
   * Required for web OAuth (not needed for native iOS apps)
   *
   * The toolkit will use this to generate and automatically refresh the JWT client secret.
   * The JWT is stored in the database and refreshed when it has less than 30 days until expiration.
   *
   * @example
   * privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg...\n-----END PRIVATE KEY-----'
   */
  privateKeyPem?: string;
}

/**
 * Microsoft Entra ID (Azure AD) social provider configuration
 *
 * An Office 365 subscription includes Entra ID as its identity provider, so "sign in
 * with Microsoft" and "SSO against our Microsoft 365 tenant" are the same OIDC flow
 * against the same endpoints. Which one you get is decided by `tenant`.
 *
 * **Requires an app registration** in the Azure portal (client ID, client secret,
 * redirect URI). Most enterprises disable user self-consent, so an administrator
 * usually has to grant consent even for the basic `openid profile email` scopes.
 * No paid Entra tier is needed — OIDC sign-in works on the free tier bundled with
 * any Microsoft 365 subscription.
 *
 * @example Public sign-in, like any other social provider
 * ```typescript
 * microsoft: {
 *   enabled: true,
 *   clientId: process.env.MS_CLIENT_ID,
 *   clientSecret: process.env.MS_CLIENT_SECRET,
 *   callbackUrl: 'https://myapp.com/auth/social/microsoft/callback',
 *   tenant: 'common',
 * }
 * ```
 *
 * @example One organisation's tenant, gated on an app role
 * ```typescript
 * microsoft: {
 *   enabled: true,
 *   clientId: process.env.MS_CLIENT_ID,
 *   clientSecret: process.env.MS_CLIENT_SECRET,
 *   callbackUrl: 'https://myapp.com/auth/social/microsoft/callback',
 *   tenant: '9f4c2a10-1b3c-4d5e-8f70-2a1b3c4d5e6f',
 *   requiredRoles: ['nauth.access'],
 * }
 * ```
 */
export interface MicrosoftSocialProviderConfig extends SocialProviderConfig {
  /**
   * Which directory may sign in.
   *
   * - `'common'` — work/school accounts from **any** directory *and* personal accounts
   * - `'organizations'` — work/school accounts from any directory
   * - `'consumers'` — personal Microsoft accounts only (outlook.com, hotmail.com, live.com)
   * - a directory GUID or verified domain — that one organisation only
   *
   * The app registration's *Supported account types* must match this value, or sign-in
   * fails with a misleading error from Microsoft.
   *
   * Note that `'common'` means everyone, not just consumers: it admits work accounts
   * from tenants you have never heard of. Pin a GUID whenever the application serves
   * exactly one organisation.
   *
   * @default 'common'
   */
  tenant?: string;

  /**
   * Additional directory ids permitted to sign in.
   *
   * Only useful alongside `'common'` or `'organizations'`, where it turns an open
   * authority into a closed allowlist. Ignored when `tenant` is already a GUID, which
   * is enforced on its own.
   *
   * @example
   * allowedTenants: ['9f4c2a10-1b3c-4d5e-8f70-2a1b3c4d5e6f']
   */
  allowedTenants?: string[];

  /**
   * App roles required to sign in, matched against the token's `roles` claim.
   *
   * A user needs **at least one** of the listed roles. Roles are defined in the app
   * registration manifest and assigned to users or groups by the tenant administrator.
   *
   * Prefer this over `requiredGroups`: the values are names you choose, they are scoped
   * to your application, and they are not subject to the groups-claim size limit.
   *
   * Checked on every sign-in, so revoking a role takes effect at the user's next login.
   *
   * @example
   * requiredRoles: ['nauth.access', 'nauth.admin']
   */
  requiredRoles?: string[];

  /**
   * Security group object ids required to sign in, matched against the `groups` claim.
   *
   * A user needs membership of **at least one** listed group. The claim carries GUIDs
   * rather than names, so these are object ids from the customer's directory.
   *
   * Entra omits the groups claim entirely once a user belongs to more than roughly 200
   * groups, substituting a pointer to Graph. Sign-in is **denied** in that case rather
   * than treated as "member of nothing". Configure the app registration to emit only
   * groups assigned to the application to avoid it, or use `requiredRoles` instead.
   *
   * @example
   * requiredGroups: ['0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9']
   */
  requiredGroups?: string[];
}

/**
 * Multi-Factor Authentication (MFA) Configuration
 *
 * Configure MFA enforcement and allowed methods for your application.
 * Supports TOTP (authenticator apps), SMS, Email, and Passkeys (WebAuthn).
 */
/**
 * MFA Grace Configuration
 *
 * Fine-grained control over when a pending MFA setup is enforced, layered on top of
 * the day-based `gracePeriod`.
 */
export interface MFAGraceConfig {
  /**
   * Skip the `MFA_SETUP_REQUIRED` challenge during the signup flow
   *
   * Keeps signup frictionless: the user receives tokens at the end of signup even when
   * MFA setup would otherwise be mandatory. Enforcement resumes on their **next login**,
   * where the `MFA_SETUP_REQUIRED` challenge is issued immediately.
   *
   * Honoured even when `gracePeriod` is `0`, which is its main use: no day-based grace,
   * but no MFA wall standing between the user and their first successful signup.
   *
   * The signup flow covers the signup request itself plus any email/phone verification
   * challenges issued by it. Every other entry point (login, social login) is unaffected.
   *
   * When this skip is applied, the signup response carries
   * `mfaGracePeriod.requiredAtNextLogin: true` so the client can offer an optional
   * setup flow straight away.
   *
   * @default false
   */
  skipForSignup?: boolean;
}

export interface MFAConfig {
  /**
   * Enable MFA system
   * @default false
   */
  enabled?: boolean;

  /**
   * MFA enforcement policy
   *
   * - 'OPTIONAL': Users can choose to enable MFA (default)
   * - 'REQUIRED': All users must enable MFA within grace period
   * - 'ADAPTIVE': MFA required based on risk factors (future: conditional triggers)
   *
   * @default 'OPTIONAL'
   */
  enforcement?: 'OPTIONAL' | 'REQUIRED' | 'ADAPTIVE';

  /**
   * Grace period in days before MFA enforcement applies
   * Only relevant when enforcement is 'REQUIRED'
   * Users can login without MFA during this period
   *
   * @default 7
   */
  gracePeriod?: number;

  /**
   * Additional grace behaviour for pending MFA setup
   *
   * These options refine *when* the `MFA_SETUP_REQUIRED` challenge is issued.
   * They apply on top of `gracePeriod`, and `skipForSignup` is honoured even when
   * `gracePeriod` is `0`.
   *
   * @example
   * ```typescript
   * mfa: {
   *   enabled: true,
   *   enforcement: 'REQUIRED',
   *   gracePeriod: 0,          // No day-based grace
   *   grace: {
   *     skipForSignup: true,   // ...but keep signup frictionless
   *   },
   * }
   * ```
   */
  grace?: MFAGraceConfig;

  /**
   * Allowed MFA methods
   * Users can register any of these methods
   *
   * - 'totp': Time-based One-Time Password (Google Authenticator, Authy, etc.)
   * - 'sms': SMS verification codes
   * - 'email': Email verification codes
   * - 'passkey': WebAuthn/FIDO2 passkeys (biometric, security keys)
   *
   * @default [MFAMethod.TOTP, MFAMethod.SMS, MFAMethod.EMAIL, MFAMethod.PASSKEY]
   */
  allowedMethods?: Array<MFADeviceMethod>;

  /**
   * Require MFA for social login
   *
   * Controls whether MFA is required when users authenticate via
   * social providers (Google, Apple, Facebook).
   *
   * - false: Skip MFA entirely for social login (default - common industry practice)
   *   Social users will NOT be required to setup or verify MFA.
   *   Rationale: Social providers already have strong authentication (often with 2FA),
   *   and OAuth flow itself provides security layer. Better UX with fewer steps.
   *
   * - true: Require MFA for social login (higher security)
   *   Social users will be required to setup and verify MFA just like password users.
   *   Rationale: Defense-in-depth. Even if social account is compromised,
   *   attacker cannot access your app without MFA.
   *
   * @default false
   *
   * @example
   * ```typescript
   * // Skip MFA entirely for social login (default - common practice)
   * mfa: {
   *   requireForSocialLogin: false
   * }
   *
   * // Require MFA for all logins including social (higher security)
   * mfa: {
   *   requireForSocialLogin: true
   * }
   * ```
   */
  requireForSocialLogin?: boolean;

  /**
   * Trusted device behavior
   *
   * Controls how devices are marked as trusted for MFA bypass:
   * - 'never': No trusted device feature (default - most secure)
   * - 'always': Automatically trust devices after successful login (no user interaction)
   * - 'user_opt_in': User must explicitly opt-in via API call after login
   *
   * When a device is trusted:
   * - Device token is stored as httpOnly cookie (web) or returned in response (mobile)
   * - Device token persists across logouts and session expiry
   * - Device token is independent of refresh token lifecycle
   * - Trusted devices can skip MFA (if bypassMFAForTrustedDevices is enabled)
   *
   * @default 'never'
   *
   * @example
   * ```typescript
   * // Always trust devices automatically (best UX)
   * mfa: {
   *   rememberDevices: 'always',
   *   rememberDeviceDays: 30,
   *   bypassMFAForTrustedDevices: true
   * }
   *
   * // User opt-in (user controls trust)
   * mfa: {
   *   rememberDevices: 'user_opt_in',
   *   rememberDeviceDays: 30,
   *   bypassMFAForTrustedDevices: true
   * }
   * ```
   */
  rememberDevices?: 'always' | 'user_opt_in' | 'never';

  /**
   * Days to remember trusted devices
   * Only relevant if rememberDevices is not 'never'
   *
   * @default 30
   */
  rememberDeviceDays?: number;

  /**
   * How many MFA verifications a user may fail within `attemptWindow` before further
   * verification is refused with `VERIFICATION_TOO_MANY_ATTEMPTS`, across every sign-in.
   *
   * A sign-in challenge allows only a few guesses, but each new sign-in starts a fresh
   * challenge. Without a limit that spans them, someone who knows the password can keep
   * signing in and guess a six-digit code. The count is cleared when a code is accepted.
   * Set `0` to turn the limit off.
   *
   * @default 10
   */
  maxAttemptsPerUser?: number;

  /**
   * Window, in seconds, over which `maxAttemptsPerUser` is counted. It starts at the first
   * failed verification and a user who is blocked can try again when it ends.
   *
   * @default 3600
   */
  attemptWindow?: number;

  /**
   * Bypass MFA verification for trusted devices
   *
   * When true, trusted devices can skip MFA verification.
   * This only applies when rememberDevices is not 'never' and device is marked as trusted.
   *
   * Note: Does NOT apply to ADAPTIVE enforcement mode, which follows its own risk-based logic.
   *
   * Security considerations:
   * - Default false: Require MFA even for trusted devices (more secure)
   * - true: Skip MFA for trusted devices (better UX, lower security)
   * - Recommended: Set to false for high-security applications
   *
   * @default false
   */
  bypassMFAForTrustedDevices?: boolean;

  /**
   * Issuer name for TOTP QR codes
   * Displayed in authenticator apps
   *
   * @default 'nauth-toolkit'
   */
  issuer?: string;

  /**
   * TOTP-specific configuration
   */
  totp?: TOTPConfig;

  /**
   * Passkey/WebAuthn-specific configuration
   */
  passkey?: PasskeyConfig;

  /**
   * Backup codes configuration
   * Recovery codes for when users lose access to their MFA devices
   */
  backup?: BackupCodesConfig;

  /**
   * Adaptive MFA configuration (future: conditional MFA based on risk)
   * NOTE: PLACEHOLDER - Full implementation in future phase
   */
  adaptive?: AdaptiveMFAConfig;
}

/**
 * TOTP (Time-based One-Time Password) Configuration
 * Used for authenticator apps like Google Authenticator, Authy, 1Password
 */
export interface TOTPConfig {
  /**
   * Time window for TOTP validation
   * Number of steps to check before/after current time
   * Higher values are more lenient but less secure
   *
   * @default 1 (checks current + 1 step before/after = 3 total)
   */
  window?: number;

  /**
   * Time step in seconds
   * Standard TOTP uses 30 seconds
   *
   * @default 30
   */
  stepSeconds?: number;

  /**
   * Number of digits in generated code
   *
   * @default 6
   */
  digits?: number;

  /**
   * Hash algorithm for TOTP
   *
   * @default 'sha1' (most compatible with authenticator apps)
   */
  algorithm?: 'sha1' | 'sha256' | 'sha512';
}

/**
 * Passkey/WebAuthn Configuration
 * Used for biometric authentication and hardware security keys
 */
export interface PasskeyConfig {
  /**
   * Relying Party name (displayed during passkey creation)
   * Should be your application name
   *
   * @example 'MyApp', 'Acme Corporation'
   */
  rpName: string;

  /**
   * Relying Party ID (domain without protocol/port)
   * Must match the domain serving your application
   *
   * @example 'myapp.com', 'example.com'
   */
  rpId: string;

  /**
   * Expected origin for WebAuthn operations
   * Must include protocol and optionally port
   *
   * @example 'https://myapp.com', 'http://localhost:3000'
   */
  origin?: string | string[];

  /**
   * Timeout for passkey operations in milliseconds
   *
   * @default 60000 (60 seconds)
   */
  timeout?: number;

  /**
   * Require user verification (biometric/PIN)
   * 'required' | 'preferred' | 'discouraged'
   *
   * @default 'preferred'
   */
  userVerification?: 'required' | 'preferred' | 'discouraged';

  /**
   * Authenticator attachment preference
   * - 'platform': Built-in authenticators (Touch ID, Face ID, Windows Hello)
   * - 'cross-platform': Removable authenticators (USB security keys)
   *
   * @default undefined (allow both)
   */
  authenticatorAttachment?: 'platform' | 'cross-platform';
}

/**
 * Backup/Recovery Codes Configuration
 * Single-use codes for account recovery when MFA devices are unavailable
 */
export interface BackupCodesConfig {
  /**
   * Enable backup codes
   *
   * @default true
   */
  enabled?: boolean;

  /**
   * Number of backup codes to generate
   *
   * @default 10
   */
  codeCount?: number;

  /**
   * Length of each backup code (characters)
   *
   * @default 8
   */
  codeLength?: number;
}

/**
 * Adaptive MFA Configuration
 *
 * Configures risk-based authentication that evaluates login context
 * (device, IP, location) against user history to determine MFA requirements.
 *
 * Risk levels are evaluated in order: low → medium → high.
 * Each level can have different actions (allow, require_mfa, block_signin).
 *
 * @example
 * ```typescript
 * adaptive: {
 *   triggers: ['new_device', 'new_ip', 'new_country'],
 *   riskLevels: {
 *     low: { maxScore: 20, action: 'allow', notifyUser: false },
 *     medium: { maxScore: 50, action: 'require_mfa', notifyUser: true },
 *     high: { maxScore: 100, action: 'block_signin', notifyUser: true }
 *   },
 *   blockedSignIn: {
 *     blockDuration: 60, // minutes
 *     message: 'Sign-in blocked due to suspicious activity'
 *   }
 * }
 * ```
 */
export interface AdaptiveMFAConfig {
  /**
   * Risk factors that trigger MFA requirement
   *
   * Triggers that are evaluated during authentication:
   * - 'new_device': First login from unknown device
   * - 'new_ip': Login from new IP address
   * - 'new_country': Login from different country
   * - 'impossible_travel': Geographic distance/time anomaly
   * - 'suspicious_activity': Unusual behavior patterns
   * - 'recent_password_reset': Password was reset/changed after last successful login
   *
   * @default ['new_device', 'new_ip', 'new_country']
   */
  triggers?: Array<
    'new_device' | 'new_ip' | 'new_country' | 'impossible_travel' | 'suspicious_activity' | 'recent_password_reset'
  >;

  /**
   * Risk score threshold (0-100) to require MFA
   *
   * @default 50
   */
  riskThreshold?: number;

  /**
   * Custom risk factor weights (overrides defaults)
   *
   * Default weights:
   * - new_device: 25
   * - new_ip: 15
   * - new_country: 25
   * - impossible_travel: 40
   * - suspicious_activity: 30
   * - incomplete_location_data: 20
   *
   * @example
   * ```typescript
   * riskWeights: {
   *   new_device: 25,
   *   new_country: 30,
   *   incomplete_location_data: 25
   * }
   * ```
   */
  riskWeights?: Record<string, number>;

  /**
   * Risk level thresholds and actions
   *
   * Defines score ranges and what action to take at each level.
   * Scores are evaluated in order: low → medium → high.
   *
   * @default
   * ```typescript
   * {
   *   low: { maxScore: 20, action: 'allow', notifyUser: false },
   *   medium: { maxScore: 50, action: 'require_mfa', notifyUser: true },
   *   high: { maxScore: 100, action: 'require_mfa', notifyUser: true }
   * }
   * ```
   *
   * @example High-security configuration
   * ```typescript
   * riskLevels: {
   *   low: { maxScore: 20, action: 'allow', notifyUser: false },
   *   medium: { maxScore: 50, action: 'require_mfa', notifyUser: true },
   *   high: { maxScore: 100, action: 'block_signin', notifyUser: true }
   * }
   * ```
   */
  riskLevels?: {
    low?: RiskLevelConfig;
    medium?: RiskLevelConfig;
    high?: RiskLevelConfig;
  };

  /**
   * Blocked sign-in behavior
   *
   * Configuration for when high-risk sign-ins are blocked.
   */
  blockedSignIn?: {
    /**
     * Duration (in minutes) to block user before allowing retry
     * If not set, block is permanent until manual review
     *
     * @default undefined (permanent until manual review)
     */
    blockDuration?: number;

    /**
     * Block scope for `block_signin` decisions.
     *
     * Controls what gets blocked when a high-risk sign-in is detected:
     * - `user`: blocks the entire user (all devices/locations) until expiry/unblock
     * - `device`: blocks only the current device (identified by `deviceToken`)
     * - `ip`: blocks only the current IP address
     *
     * WARNING: `user` scope can be abused as a denial-of-service vector if attackers
     * can repeatedly trigger high-risk decisions. Prefer `device` or `ip` in most apps.
     *
     * The narrowing side of that trade-off is worth stating plainly: `device` and `ip`
     * are identified by values the client supplies, so a caller presenting a *different*
     * device token or IP is not covered by an existing block — that request is scored
     * from scratch instead, and the same risk factors block it again. Omitting the
     * value entirely does not evade the block: a request that presents no device token
     * (or no IP) cannot claim to be a different device, and stays blocked. Use `user`
     * where the block must hold regardless of what the client presents.
     *
     * @default 'user'
     */
    scope?: 'user' | 'device' | 'ip';

    /**
     * Custom message to show user when blocked
     *
     * @default 'Sign-in blocked due to suspicious activity. Please contact support.'
     */
    message?: string;

    /**
     * Error code to return when blocked
     *
     * @default 'SIGNIN_BLOCKED_HIGH_RISK'
     */
    errorCode?: string;
  };

  /**
   * Maximum realistic travel speed in km/h for impossible travel detection
   *
   * Used to determine if geographic distance between two locations
   * is impossible given the time elapsed.
   *
   * @default 900 (commercial airliner speed)
   */
  maxTravelSpeed?: number;

  /**
   * Minimum time (hours) required between country changes when city data is missing
   *
   * Conservative threshold for detecting suspicious country changes when
   * MaxMind doesn't provide city-level data. If countries differ and either
   * city is unknown, flag as suspicious if time < threshold.
   *
   * @default 2 (2 hours minimum between country changes)
   *
   * @example
   * ```typescript
   * countryChangeThreshold: 3 // Require 3 hours minimum between country changes
   * ```
   */
  countryChangeThreshold?: number;

  /**
   * Time window (hours) to check for suspicious activity
   *
   * How far back to look for suspicious audit events (failed logins,
   * token reuse, etc.) when evaluating risk.
   *
   * @default 1 (1 hour)
   */
  suspiciousActivityWindow?: number;
}

/**
 * Risk level configuration
 *
 * Defines behavior for a specific risk level (low, medium, high).
 *
 * @example
 * ```typescript
 * {
 *   maxScore: 50,
 *   action: 'require_mfa',
 *   notifyUser: true
 * }
 * ```
 */
export interface RiskLevelConfig {
  /**
   * Maximum risk score for this level (0-100)
   *
   * Scores are evaluated in order: low → medium → high.
   * Example: If low.maxScore = 20 and medium.maxScore = 50:
   * - Score 0-20: low
   * - Score 21-50: medium
   * - Score 51-100: high
   */
  maxScore: number;

  /**
   * Action to take when risk score falls in this level
   *
   * - 'allow': Allow sign-in without MFA (normal flow)
   * - 'require_mfa': Require MFA verification before allowing sign-in
   * - 'block_signin': Block sign-in entirely (return error)
   *
   * @default 'allow' for low, 'require_mfa' for medium/high
   */
  action?: 'allow' | 'require_mfa' | 'block_signin';

  /**
   * Whether to notify user of this risk event
   *
   * Triggers onAdaptiveMFATriggered lifecycle hook when true.
   *
   * @default false for low, true for medium/high
   */
  notifyUser?: boolean;
}

/**
 * Adaptive MFA risk event payload
 *
 * Rich context provided to lifecycle hooks when adaptive MFA evaluates
 * a login attempt and detects risk factors.
 *
 * @example
 * ```typescript
 * onAdaptiveMFATriggered: async (payload) => {
 *   console.log(`Risk score: ${payload.riskScore}`);
 *   console.log(`Risk factors: ${payload.riskFactors.join(', ')}`);
 *   console.log(`Action: ${payload.action}`);
 * }
 * ```
 */
/**
 * User information in adaptive MFA risk event payload
 */
export interface AdaptiveMFAUser {
  /**
   * User's unique identifier (UUID v4)
   */
  sub: string;

  /**
   * User's email address
   */
  email: string;

  /**
   * User's username (optional)
   */
  username?: string;

  /**
   * User's phone number (optional)
   * E.164 format
   */
  phoneNumber?: string;
}

export interface AdaptiveMFARiskEventPayload {
  /**
   * User being authenticated
   */
  user: AdaptiveMFAUser;

  /**
   * Risk assessment results
   */
  riskScore: number;
  riskLevel: 'low' | 'medium' | 'high';
  riskFactors: string[];

  /**
   * Action that will be taken
   */
  action: 'allow' | 'require_mfa' | 'block_signin';

  /**
   * Client context (IP, device, location, etc.)
   */
  clientInfo: {
    ipAddress?: string;
    ipCountry?: string;
    ipCity?: string;
    deviceId?: string;
    deviceName?: string;
    deviceType?: string;
    userAgent?: string;
    platform?: string;
    browser?: string;
  };

  /**
   * Authentication context
   */
  authMethod: string; // 'password', 'google', 'apple', etc.

  /**
   * Timestamp of the event
   */
  timestamp: Date;

  /**
   * Additional metadata
   */
  metadata?: Record<string, unknown>;
}

/**
 * Sign-in blocked event payload
 *
 * Extended payload for when a sign-in is blocked due to high risk.
 * Includes blocking details (duration, expiration, message).
 */
export interface SignInBlockedPayload extends AdaptiveMFARiskEventPayload {
  /**
   * Block duration (in minutes) if temporary, undefined if permanent
   */
  blockDuration?: number;

  /**
   * When the block will expire (if temporary)
   */
  blockExpiresAt?: Date;

  /**
   * Message shown to user
   */
  message: string;
}

/**
 * Token Delivery Configuration
 *
 * Controls how JWT tokens are delivered to clients across different
 * transports. Defaults to 'json' to remain protocol-agnostic.
 */
export interface TokenDeliveryConfig {
  /**
   * Delivery method for tokens
   * - 'json': Response body only (default)
   * - 'cookies': httpOnly cookies only (browser web apps)
   * - 'hybrid': Cookies first (web), then Authorization header (mobile)
   *
   * @default 'json'
   */
  method?: 'json' | 'cookies' | 'hybrid';

  /**
   * Reject per-route delivery overrides that contradict `method`.
   *
   * A route can override delivery — `nauth.helpers.tokenDelivery('json')` on
   * Express/Fastify, `@TokenDelivery('json')` on NestJS. An override only makes sense
   * when `method` permits both transports, i.e. `'hybrid'`. Asking for JSON under
   * `method: 'cookies'` means a route quietly opting out of httpOnly cookies, which is
   * usually a mistake and occasionally a vulnerability.
   *
   * - `false` (default): the conflict is logged as a warning and the override is honoured.
   * - `true`: the conflict throws `BEARER_NOT_ALLOWED` / `COOKIES_NOT_ALLOWED`.
   *
   * Defaults to `false` so that upgrading cannot break a running application. NestJS
   * has always thrown here regardless of this flag; setting it to `true` aligns
   * Express and Fastify with that behaviour, and it is the recommended setting for new
   * applications. A future major release will make `true` the default.
   *
   * @default false
   */
  strictOverrides?: boolean;

  /**
   * Cookie name prefix for all authentication cookies
   *
   * All cookie names are prefixed with this value to avoid conflicts with other cookies.
   * Default: 'nauth_'
   *
   * Cookie names generated:
   * - `${prefix}access_token` (default: 'nauth_access_token')
   * - `${prefix}refresh_token` (default: 'nauth_refresh_token')
   * - CSRF cookie name is also prefixed (configured via security.csrf.cookieName)
   *
   * @default 'nauth_'
   *
   * @example
   * ```typescript
   * // Custom prefix
   * cookieNamePrefix: 'myapp_'
   * // Results in: 'myapp_access_token', 'myapp_refresh_token'
   * ```
   */
  cookieNamePrefix?: string;

  /**
   * Advanced cookie options (rarely needed)
   *
   * Smart defaults:
   * - Names: 'nauth_access_token', 'nauth_refresh_token' (prefixed by cookieNamePrefix)
   * - httpOnly: true (always)
   * - secure: true (configurable below for localhost/dev)
   * - sameSite: 'strict' (configurable below)
   * - path: '/' (configurable below)
   */
  cookieOptions?: {
    /**
     * Use secure cookies (HTTPS only)
     * @default true
     */
    secure?: boolean;

    /**
     * SameSite cookie attribute
     * @default 'strict'
     */
    sameSite?: 'strict' | 'lax' | 'none';

    /**
     * Cookie path
     * @default '/'
     */
    path?: string;

    /**
     * Cookie domain (for subdomain sharing)
     * @example '.myapp.com'
     */
    domain?: string;
    /**
     * Cookie priority (Chrome 119+). High reduces eviction when storage is full.
     * @default 'high'
     */
    priority?: 'low' | 'medium' | 'high';
  };

  /**
   * Strict hybrid policy (origin-based) used when method === 'hybrid'.
   *
   * Origin classification:
   * - webOrigins → cookies delivery
   * - nativeOrigins → json delivery
   *
   * Optional per-delivery refresh token TTL overrides allow issuing
   * different refresh lifetimes for cookie vs json clients (e.g. short
   * TTL for browsers, long TTL for mobile/workers). Both fields are
   * optional and fall back to jwt.refreshToken.expiresIn when unset.
   * These fields are only consulted when method === 'hybrid'.
   */
  hybridPolicy?: {
    webOrigins?: string[];
    nativeOrigins?: string[];
    /**
     * Refresh token TTL applied when a request resolves to 'cookies' delivery.
     * Format: duration string ('7d', '12h') or seconds (number).
     * Falls back to jwt.refreshToken.expiresIn if unset.
     */
    cookieRefreshExpiresIn?: string | number;
    /**
     * Refresh token TTL applied when a request resolves to 'json' delivery.
     * Format: duration string ('90d', '24h') or seconds (number).
     * Falls back to jwt.refreshToken.expiresIn if unset.
     */
    jsonRefreshExpiresIn?: string | number;
  };
}

/**
 * Challenge Configuration
 *
 * Controls challenge session behavior for authentication challenges
 * (email verification, phone verification, MFA challenges, etc.)
 */
export interface ChallengeConfig {
  /**
   * Maximum allowed attempts per challenge session
   *
   * Users get this many attempts before the challenge session is invalidated.
   * The (maxAttempts + 1)th failure will cause "Maximum challenge attempts exceeded" error.
   *
   * @default 3
   *
   * @example
   * ```typescript
   * challenge: {
   *   maxAttempts: 3 // User gets 3 attempts, 4th failure causes error
   * }
   * ```
   */
  maxAttempts?: number;
}

/**
 * Email Notifications Configuration
 *
 * Controls which lifecycle notification emails are sent by the system.
 * Provides granular control over each notification type with global kill switch.
 *
 * **Design Principles:**
 * - All optional notifications default to DISABLED (opt-in)
 * - Code emails (verification, password reset) default to ENABLED
 * - Consumers can suppress ANY email and implement custom hooks
 * - Global `enabled` switch disables everything (for dev/test environments)
 *
 * **Hook Alternative:**
 * Consumers can suppress built-in emails and implement custom hooks:
 * - `IPasswordChangedHook` for password changed alerts
 * - `IMFADeviceRemovedHook` for MFA device removal alerts
 * - `IAdaptiveMFARiskDetectedHook` for risk detection alerts
 * - `IAccountStatusChangedHook` for account enable/disable notifications
 * - `IEmailChangedHook` for email change alerts (sends TWO emails)
 * - `ISessionsRevokedHook` for session revocation alerts
 * - `IMFAFirstEnabledHook` for MFA first enabled confirmation
 */
export interface EmailNotificationsConfig {
  /**
   * Global email notifications kill switch
   *
   * When false, ALL emails are disabled (including verification codes).
   * Useful for development/testing environments.
   *
   * @default true
   */
  enabled?: boolean;

  /**
   * Granular email suppression controls
   *
   * Optional notification types can be individually suppressed.
   * Suppressed emails will NOT be sent by built-in email provider.
   *
   * **Default Behavior:**
   * - Optional notifications default to `true` (DISABLED, opt-in required)
   * - Code emails (verification, password reset, admin password reset) cannot be suppressed
   *
   * **Hook Alternative:**
   * Set notification to `true` (suppressed) and implement corresponding hook
   * for full control over content and delivery channel.
   */
  suppress?: {
    /**
     * Welcome email after successful signup
     *
     * Sent via `IPostSignupHookProvider` when `requiresVerification = false`.
     *
     * @default true (DISABLED, opt-in)
     */
    welcome?: boolean;

    /**
     * Password changed security alert
     *
     * Hook: `IPasswordChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    passwordChanged?: boolean;

    /**
     * MFA device removed security alert
     *
     * Hook: `IMFADeviceRemovedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    mfaDeviceRemoved?: boolean;

    /**
     * Adaptive MFA risk detection alert
     *
     * Hook: `IAdaptiveMFARiskDetectedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    adaptiveMfaRiskDetected?: boolean;

    /**
     * Account disabled notification
     *
     * Hook: `IAccountStatusChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    accountDisabled?: boolean;

    /**
     * Account enabled notification
     *
     * Hook: `IAccountStatusChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    accountEnabled?: boolean;

    /**
     * Email changed alert (sent to OLD email address)
     *
     * Security notification when email address is changed.
     * Hook: `IEmailChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    emailChangedOld?: boolean;

    /**
     * Email changed confirmation (sent to NEW email address)
     *
     * Confirmation when email address is changed.
     * Hook: `IEmailChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    emailChangedNew?: boolean;

    /**
     * Phone changed security alert
     *
     * Sent to the account email when the phone number changes, naming any SMS MFA
     * devices removed with it.
     *
     * Hook: `IPhoneChangedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    phoneChanged?: boolean;

    /**
     * Sessions revoked security alert
     *
     * Hook: `ISessionsRevokedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    sessionsRevoked?: boolean;

    /**
     * MFA first enabled confirmation
     *
     * Hook: `IMFAFirstEnabledHook`
     *
     * @default true (DISABLED, opt-in)
     */
    mfaFirstEnabled?: boolean;

    /**
     * MFA method added notification
     *
     * Sent when a user adds an additional MFA method after MFA is already enabled
     * (e.g., adding Passkey after already having TOTP).
     *
     * Hook: `IMFAMethodAddedHook`
     *
     * @default true (DISABLED, opt-in)
     */
    mfaMethodAdded?: boolean;
  };
}

/**
 * Geolocation configuration
 *
 * Configures IP geolocation using MaxMind GeoIP2 database files.
 * Platform-agnostic - works on all platforms where Node.js runs.
 *
 * @example
 * ```typescript
 * geoLocation: {
 *   maxMind: {
 *     licenseKey: process.env.MAXMIND_LICENSE_KEY, // Your env var name
 *     accountId: parseInt(process.env.MAXMIND_ACCOUNT_ID || '0'),
 *     // dbPath not set = uses system temp directory
 *   }
 * }
 * ```
 */
/**
 * Where the MaxMind database files are fetched from.
 *
 * Omitting `download` entirely from the MaxMind config means the toolkit never fetches
 * anything - it loads whatever `.mmdb` files are already in `dbPath`, and
 * `updateGeoLocationDatabase()` refuses to run. That is the mode to use when a sidecar,
 * an init container, `geoipupdate` or a shared volume puts the files there for you.
 */
export type MaxMindDownloadSource =
  /**
   * MaxMind's own download API.
   *
   * Rate-limited per licence key, which is the constraint a large fleet runs into when
   * every instance downloads on boot.
   */
  | {
      /** Discriminant selecting MaxMind's download API */
      from: 'maxmind';

      /** MaxMind license key */
      licenseKey: string;

      /** MaxMind account ID */
      accountId: number;

      /**
       * Download during startup rather than waiting for an explicit
       * `updateGeoLocationDatabase()` call.
       *
       * Startup awaits the download, so the instance never serves a request against an
       * unloaded database. Files already on disk and under 24 hours old are reused, and
       * a distributed storage adapter serialises instances that boot together.
       *
       * @default true
       */
      onStartup?: boolean;
    }
  /**
   * Your own HTTPS mirror.
   *
   * WHY: a mirror you control has no per-key rate limit, so a large container fleet can
   * boot without instances losing the race and starting with no geolocation data.
   */
  | {
      /** Discriminant selecting a custom HTTPS source */
      from: 'url';

      /**
       * Where to fetch each edition.
       *
       * A template containing `{edition}`, substituted per configured edition:
       * `'https://cdn.example.com/geoip/{edition}.tar.gz'`
       *
       * Or an explicit URL per edition, for sources with no shared naming scheme:
       * `{ 'GeoLite2-City': 'https://...', 'GeoLite2-Country': 'https://...' }`
       *
       * **Accepted content:** either a `.tar.gz` in MaxMind's own layout - so a straight
       * mirror of their archive works unchanged - or a bare `.mmdb`. The format is
       * detected from the response bytes rather than the URL, so a presigned URL
       * carrying a query string is fine.
       *
       * **Scheme:** `https://` only, or `http://` for a host resolving to loopback.
       * `s3://` is rejected - the toolkit ships no AWS SDK and does not sign S3
       * requests, so use the bucket's HTTPS endpoint or a presigned URL.
       */
      url: string | Record<string, string>;

      /**
       * HTTP Basic credentials for {@link url}
       *
       * Only for sources that authenticate that way; a presigned URL or a public mirror
       * needs none.
       */
      auth?: {
        /** Basic auth username */
        username: string;
        /** Basic auth password */
        password: string;
      };

      /**
       * Download during startup rather than waiting for an explicit
       * `updateGeoLocationDatabase()` call.
       *
       * @default true
       */
      onStartup?: boolean;
    };

export interface GeoLocationConfig {
  /**
   * MaxMind GeoIP2 configuration
   */
  maxMind?: {
    /**
     * Directory holding the `.mmdb` files
     *
     * Absolute, or relative to `process.cwd()`. Defaults to `os.tmpdir()/nauth_maxmind`,
     * which is container-local and cleared on reboot - point it at a persistent or
     * shared volume if instances should reuse each other's downloads.
     *
     * @default os.tmpdir() + '/nauth_maxmind'
     */
    dbPath?: string;

    /**
     * Which databases to load, and to download when {@link download} is set
     *
     * @default ['GeoLite2-City', 'GeoLite2-Country']
     */
    editions?: string[];

    /**
     * Where to fetch the databases from
     *
     * Omit to load files already present in {@link dbPath} and never fetch anything.
     *
     * @example MaxMind's API, downloading at startup
     * ```typescript
     * download: { from: 'maxmind', licenseKey: '...', accountId: 123 }
     * ```
     *
     * @example MaxMind's API, but only when your own scheduler calls
     *   `updateGeoLocationDatabase()`
     * ```typescript
     * download: { from: 'maxmind', licenseKey: '...', accountId: 123, onStartup: false }
     * ```
     *
     * @example Your own mirror - no MaxMind credentials involved
     * ```typescript
     * download: { from: 'url', url: 'https://cdn.example.com/geoip/{edition}.tar.gz' }
     * ```
     */
    download?: MaxMindDownloadSource;

    /**
     * Refuse to start when no database could be loaded
     *
     * Startup otherwise logs a warning and continues, which leaves every lookup silently
     * answering `{}` until something reloads the databases. Setting this makes startup
     * throw instead, so an instance never serves traffic without geolocation data.
     *
     * Defaults to `true` for `download.from: 'url'`: mirroring the database yourself is
     * a deliberate act, and the whole point is that boot should not proceed without it.
     * The MaxMind API path and disk-only mode default to `false`, matching how they have
     * always behaved.
     *
     * @default true when download.from is 'url', otherwise false
     */
    requireDatabaseOnStartup?: boolean;
  };
}

/**
 * Google reCAPTCHA configuration
 *
 * Configures bot protection for authentication endpoints using Google reCAPTCHA.
 * Supports v2 (checkbox), v3 (score-based), and Enterprise versions.
 *
 * **Security Model:**
 * - Token validation happens server-side only (never trust client)
 * - Enforced per route: the shipped `signup` and `login` routes require a token when
 *   `enabled` is true; hand-written routes opt in with `requireRecaptcha()` /
 *   `@RequireRecaptcha()`
 * - Automatic exemption for social OAuth endpoints
 *
 * @example Typical web app configuration
 * ```typescript
 * import { RecaptchaV3Provider } from '@nauth-toolkit/recaptcha';
 *
 * recaptcha: {
 *   enabled: true,
 *   provider: new RecaptchaV3Provider({
 *     secretKey: process.env.RECAPTCHA_SECRET_KEY!,
 *   }),
 *   minimumScore: 0.5,
 * }
 * ```
 */
export interface RecaptchaConfig {
  /**
   * Enable reCAPTCHA validation
   *
   * When enabled, the shipped `signup` and `login` routes require and validate a
   * reCAPTCHA token. Other endpoints are unaffected until they opt in with
   * `requireRecaptcha()` / `@RequireRecaptcha()`; the toolkit validates a token only
   * in `AuthService.signup()` and `AuthService.login()`.
   *
   * @default false
   */
  enabled: boolean;

  /**
   * reCAPTCHA provider implementation
   *
   * Choose based on your requirements:
   * - `RecaptchaV2Provider`: Checkbox-based (explicit user interaction)
   * - `RecaptchaV3Provider`: Score-based invisible (recommended for most apps)
   * - `RecaptchaEnterpriseProvider`: Advanced features for enterprise use
   *
   * @example v3 (recommended)
   * ```typescript
   * provider: new RecaptchaV3Provider({
   *   secretKey: process.env.RECAPTCHA_SECRET_KEY!,
   * })
   * ```
   *
   * @example v2 (checkbox)
   * ```typescript
   * provider: new RecaptchaV2Provider({
   *   secretKey: process.env.RECAPTCHA_V2_SECRET_KEY!,
   * })
   * ```
   */
  provider: RecaptchaProvider;

  /**
   * Minimum acceptable score for v3/Enterprise (0.0 - 1.0)
   *
   * Lower scores indicate likely bot activity:
   * - 0.0: Very likely a bot
   * - 0.5: Neutral (recommended threshold)
   * - 1.0: Very likely a human
   *
   * Only applies to v3 and Enterprise versions.
   * Ignored for v2 (checkbox-based has no score).
   *
   * Used as the default threshold when no per-action override is set
   * in `actionScores`.
   *
   * **Security vs UX trade-off:**
   * - Higher threshold (0.7+): More secure, may block legitimate users
   * - Lower threshold (0.3-0.5): More permissive, may allow some bots
   *
   * @default 0.5
   *
   * @example Strict security
   * ```typescript
   * minimumScore: 0.7 // Block suspicious traffic aggressively
   * ```
   */
  minimumScore?: number;

  /**
   * Per-action minimum score overrides for v3/Enterprise
   *
   * Allows different score thresholds for different reCAPTCHA actions.
   * Falls back to `minimumScore` (or default 0.5) for actions not listed here.
   *
   * The action name must match the action used on the frontend when generating
   * the reCAPTCHA token (e.g., `grecaptcha.execute(siteKey, { action: 'login' })`).
   *
   * Common actions: `login`, `signup`, `password_reset`, `change_email`
   *
   * @example Different thresholds per action
   * ```typescript
   * actionScores: {
   *   login: 0.3,   // More permissive for login (returning users)
   *   signup: 0.7,  // Stricter for signup (prevent bot registrations)
   * }
   * ```
   */
  actionScores?: Record<string, number>;

  /**
   * Startup validation behavior
   *
   * Controls what happens when reCAPTCHA provider configuration is validated
   * during NAuth initialization:
   *
   * - `'warn'` (default): Log a warning if validation fails, but continue startup
   * - `'error'`: Throw an error and halt startup if validation fails
   * - `false`: Skip startup validation entirely
   *
   * Validation makes a lightweight probe request to Google's API using a dummy token.
   * No real assessment is created. The probe verifies API keys, project access,
   * and network connectivity.
   *
   * @default 'warn'
   *
   * @example Halt startup on misconfiguration (recommended for production)
   * ```typescript
   * recaptcha: {
   *   enabled: true,
   *   provider: new RecaptchaEnterpriseProvider({ ... }),
   *   validateOnStartup: 'error',
   * }
   * ```
   */
  validateOnStartup?: 'warn' | 'error' | false;
}
