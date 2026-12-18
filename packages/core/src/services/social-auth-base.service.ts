import { Repository } from 'typeorm';
import { BaseUser } from '../entities';
import { IUser } from '../interfaces/entities.interface';
import { AuthService } from './auth.service';
import { SocialAuthService } from './social-auth.service';
import { TrustedDeviceService } from './trusted-device.service';
import { JwtService } from './jwt.service';
import { SessionService } from './session.service';
import { AuthChallengeHelperService } from './auth-challenge-helper.service';
import { ContextStorage, SOCIAL_SIGNUP_PREFERENCES, SocialSignupPreferences } from '../utils/context-storage';
import { resolveRefreshExpiresIn } from '../utils/token-delivery-policy';
import type { NAuthRequest } from '../platform/interfaces';
import { ClientInfoService } from './client-info.service';
import { PhoneVerificationService } from './phone-verification.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { NAuthConfig, SocialProviderConfig } from '../interfaces/config.interface';
import { ISocialAuthStateStore } from '../interfaces/social-auth-state-store.interface';
import { NAuthLogger } from '../utils/nauth-logger';
import { AuthResponseDTO, HandleCallbackDTO, VerifyTokenDTO } from '../dto';
import { OAuthUserProfile } from '../interfaces/oauth.interface';
import { ISocialAuthProviderService } from '../interfaces/social-auth-provider.interface';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { ensureValidatedDto } from '../utils/dto-validator';
import { claimUnverifiedAccount } from './unverified-account-claim';
import { writeAsLiveCaller } from './caller-liveness';

/**
 * Request-scoped context key holding the id of a user created during THIS social request.
 *
 * Lets `createAuthResponse` tell a first-time social signup apart from a returning login
 * without changing the `findOrCreateUser` extension point, so `mfa.grace.skipForSignup`
 * treats social signup the same as password signup.
 */
const SOCIAL_SIGNUP_USER_ID = 'SOCIAL_SIGNUP_USER_ID';

/**
 * Normalize an email the way the request DTOs do (trimmed, lowercased).
 *
 * @param email - Email to normalize
 * @returns Normalized email
 */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Base Social Auth Provider Service
 *
 * Abstract base class that provides common functionality for all social auth providers.
 * Provider-specific services (Google, Apple, Facebook, GitHub, etc.) should extend this class
 * and implement provider-specific OAuth client logic.
 *
 * This base class handles:
 * - User creation/lookup
 * - Social account linking
 * - JWT token generation
 * - Session management
 * - Challenge system integration
 *
 * **Key Design:**
 * - No hardcoded provider names - works with any provider
 * - Provider config accessed dynamically via `providerName`
 * - Future developers can add new providers without modifying this class
 *
 * @example
 * ```typescript
 * @Injectable()
 * export class GitHubSocialAuthService extends BaseSocialAuthProviderService {
 *   readonly providerName = 'github';
 *
 *   constructor(
 *     // ... dependencies
 *     private readonly githubOAuthClient: GitHubOAuthClient,
 *   ) {
 *     super(/* ... base dependencies *\/);
 *   }
 *
 *   protected async getOAuthProfile(code: string, state: string): Promise<OAuthUserProfile> {
 *     // Provider-specific implementation
 *   }
 * }
 * ```
 */
export abstract class BaseSocialAuthProviderService implements ISocialAuthProviderService {
  abstract readonly providerName: string;

  /**
   * Users that the current sign-in reached through a link that already existed. Such a sign-in
   * may only refresh the link it found: if the link has gone by the time it is written, the
   * account changed hands and the sign-in must not put the link back.
   */
  private readonly reachedThroughLink = new WeakSet<object>();

  constructor(
    protected readonly config: NAuthConfig,
    protected readonly logger: NAuthLogger,
    protected readonly authService: AuthService,
    protected readonly socialAuthService: SocialAuthService,
    protected readonly jwtService: JwtService,
    protected readonly sessionService: SessionService,
    protected readonly challengeHelper: AuthChallengeHelperService,
    protected readonly clientInfoService: ClientInfoService,
    // State store for OAuth CSRF protection - MUST be shared across instances (StorageAdapter-backed)
    protected readonly stateStore: ISocialAuthStateStore,
    // User repository for creating social users
    protected readonly userRepository: Repository<BaseUser>,
    // Phone verification service (optional - only available when SMS provider is configured)
    protected readonly phoneVerificationService?: PhoneVerificationService,
    protected readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
    protected readonly trustedDeviceService?: TrustedDeviceService, // Optional - only available when rememberDevices is not 'never'
    protected readonly hookRegistry?: import('./hook-registry.service').HookRegistryService, // Optional - hook registry for lifecycle hooks
  ) {}

  /**
   * Get provider configuration dynamically
   *
   * Accesses config.social[providerName] without hardcoding provider names.
   * This allows any provider to work without modifying core code.
   *
   * @returns Provider configuration from NAuthConfig
   * @protected
   */
  protected getProviderConfig(): SocialProviderConfig | null {
    const socialConfig = this.config.social;
    if (!socialConfig) return null;

    // Access config dynamically using providerName (no hardcoding)
    const providerConfig = (socialConfig as Record<string, SocialProviderConfig | undefined>)[this.providerName];
    return providerConfig || null;
  }

  /**
   * Generate OAuth authorization URL for this provider
   *
   * Must be implemented by provider-specific services to generate the OAuth URL.
   *
   * @param state - Optional state parameter for CSRF protection
   * @returns Authorization URL to redirect user to
   * @throws {BadRequestException} When provider is not properly configured
   */
  abstract getAuthUrl(state?: string): Promise<string>;

  /**
   * Get user profile from OAuth callback
   *
   * Must be implemented by provider-specific services to exchange code for tokens
   * and fetch user profile.
   *
   * @param code - Authorization code from OAuth callback
   * @param state - State parameter from OAuth callback
   * @param profileData - Optional profile data from OAuth callback (e.g., Apple user field)
   * @returns OAuth user profile
   * @protected
   */
  protected abstract getOAuthProfile(
    code: string,
    state: string,
    profileData?: Record<string, unknown>,
  ): Promise<OAuthUserProfile>;

  /**
   * Verify social authentication token from native mobile apps
   *
   * Must be implemented by provider-specific services to verify ID tokens.
   *
   * @param idToken - ID token from native SDK
   * @param accessToken - Optional access token from native SDK
   * @param profileData - Optional profile data from native SDK
   * @returns OAuth user profile
   * @protected
   */
  protected abstract verifyNativeToken(
    idToken: string,
    accessToken?: string,
    profileData?: Record<string, unknown>,
  ): Promise<OAuthUserProfile>;

  /**
   * Handle OAuth callback and authenticate user
   *
   * Uses the provider-specific getOAuthProfile method and then handles
   * user creation, session management, and token generation.
   *
   * @param dto - HandleCallbackDTO containing code and state
   * @returns AuthResponseDTO with tokens and user data
   * @throws {NAuthException} SOCIAL_CONFIG_MISSING if provider not configured
   * @throws {NAuthException} SOCIAL_TOKEN_INVALID if OAuth flow fails
   *
   * @example
   * ```typescript
   * const response = await googleService.handleCallback({
   *   code: 'auth_code_from_google',
   *   state: 'csrf_state_token'
   * });
   * ```
   */
  async handleCallback(dto: HandleCallbackDTO): Promise<AuthResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(HandleCallbackDTO, dto);

    // Resolve hybrid-policy refresh TTL once and publish to ContextStorage so
    // AuthChallengeHelperService picks it up when minting token pairs. No-ops
    // when no ContextStorage context is active (direct unit-test invocation).
    if (ContextStorage.getStore()) {
      const req = ContextStorage.get<NAuthRequest>('REQUEST');
      ContextStorage.set('RESOLVED_REFRESH_EXPIRES_IN', resolveRefreshExpiresIn(req, this.config));
    }

    const providerConfig = this.getProviderConfig();
    if (!providerConfig) {
      throw new NAuthException(
        AuthErrorCode.SOCIAL_CONFIG_MISSING,
        `Provider configuration not found: ${this.providerName}`,
      );
    }

    // Validate state (basic CSRF protection)
    await this.validateState(dto.state);

    try {
      // Get user profile from provider
      const profile = await this.getOAuthProfile(dto.code, dto.state, dto.profileData);
      this.logger?.log?.(`[SocialAuth] ${this.providerName} callback verified (secure): ${profile.email}`);

      // Find or create user
      const user = await this.findOrCreateUser(profile, providerConfig);

      // Create or update social account
      await this.createOrUpdateSocialAccount(user, profile);

      // Generate JWT tokens and session
      const response = await this.createAuthResponse(user, 'web');
      await this.assertStillLinked(user, profile, response);
      return response;
    } catch (error) {
      if (error instanceof NAuthException) {
        throw error;
      }
      if (error instanceof Error) {
        throw new NAuthException(AuthErrorCode.SOCIAL_TOKEN_INVALID, `Social authentication failed: ${error.message}`);
      }
      throw new NAuthException(AuthErrorCode.SOCIAL_TOKEN_INVALID, 'Social authentication failed: Unknown error');
    }
  }

  /**
   * Verify social authentication token from native mobile apps
   *
   * Used when mobile apps use native SDKs (Google Sign-In, Sign in with Apple, etc.)
   * to obtain ID tokens that need backend verification.
   *
   * @param dto - VerifyTokenDTO containing idToken, optional accessToken, and profileData
   * @returns AuthResponseDTO with tokens and user data
   * @throws {NAuthException} SOCIAL_CONFIG_MISSING if provider not configured
   * @throws {NAuthException} SOCIAL_TOKEN_INVALID if token verification fails
   * @throws {NAuthException} PRESIGNUP_FAILED if pre-signup hook rejects user
   *
   * @example
   * ```typescript
   * // Google Sign-In from iOS/Android
   * const response = await googleService.verifyToken({
   *   idToken: 'eyJhbGciOiJSUzI1NiIs...',
   *   accessToken: 'ya29.a0AfH6SM...'
   * });
   *
   * // Sign in with Apple from iOS
   * const response = await appleService.verifyToken({
   *   idToken: 'eyJraWQiOiJlWGF1bm...',
   *   profileData: {
   *     name: { firstName: 'John', lastName: 'Doe' },
   *     email: 'user@privaterelay.appleid.com'
   *   }
   * });
   * ```
   */
  async verifyToken(dto: VerifyTokenDTO): Promise<AuthResponseDTO> {
    // Ensure DTO is validated (supports direct usage without framework validation)
    dto = await ensureValidatedDto(VerifyTokenDTO, dto);

    const providerConfig = this.getProviderConfig();
    if (!providerConfig || providerConfig.enabled !== true) {
      throw new NAuthException(
        AuthErrorCode.SOCIAL_CONFIG_MISSING,
        `Provider '${this.providerName}' is not configured or not enabled`,
      );
    }

    try {
      // Verify token and get profile
      // Note: For Facebook classic login, idToken may be undefined and accessToken is used instead.
      // Provider-specific implementations handle this mapping internally.
      const profile = await this.verifyNativeToken(
        dto.idToken || dto.accessToken || '',
        dto.accessToken,
        dto.profileData,
      );

      // Publish device-detected preferences for createSocialUser to seed onto a new user.
      // The native flow has no redirect, so these arrive directly on the DTO rather than
      // through the state store.
      if ((dto.timezone || dto.locale) && ContextStorage.getStore()) {
        ContextStorage.set(SOCIAL_SIGNUP_PREFERENCES, {
          timezone: dto.timezone,
          locale: dto.locale,
        });
      }

      // Find or create user
      const user = await this.findOrCreateUser(profile, providerConfig);

      // Create or update social account
      await this.createOrUpdateSocialAccount(user, profile);

      // Generate JWT tokens and session
      const response = await this.createAuthResponse(user, 'mobile');
      await this.assertStillLinked(user, profile, response);
      return response;
    } catch (error) {
      // Re-throw errors the caller can act on as-is: PRESIGNUP_FAILED (from preSignup hook),
      // EMAIL_EXISTS (the user should sign in and link the provider instead), and the limits on
      // sending the verification email an unverified address now needs (wait, then retry).
      if (
        error instanceof NAuthException &&
        (error.code === AuthErrorCode.PRESIGNUP_FAILED ||
          error.code === AuthErrorCode.EMAIL_EXISTS ||
          error.code === AuthErrorCode.RATE_LIMIT_EMAIL ||
          error.code === AuthErrorCode.RATE_LIMIT_RESEND)
      ) {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger?.error?.(`Native token verification failed for ${this.providerName}: ${errorMessage}`);
      throw new NAuthException(AuthErrorCode.SOCIAL_TOKEN_INVALID, `Token verification failed: ${errorMessage}`);
    }
  }

  /**
   * Link social account to existing user
   */
  async linkAccount(userId: string, code: string, state: string): Promise<{ message: string }> {
    // Get full user entity (need internal id for foreign keys)
    const user = (await this.userRepository.findOne({ where: { sub: userId } })) as IUser | null;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    const providerConfig = this.getProviderConfig();
    if (!providerConfig) {
      throw new NAuthException(
        AuthErrorCode.SOCIAL_CONFIG_MISSING,
        `Provider configuration not found: ${this.providerName}`,
      );
    }

    // Validate state
    await this.validateState(state);

    try {
      // Get user profile from provider
      const profile = await this.getOAuthProfile(code, state);

      // Check if account is already linked
      const existingAccount = await this.socialAuthService.findSocialAccountByProvider(this.providerName, profile.id);

      if (existingAccount) {
        throw new NAuthException(
          AuthErrorCode.SOCIAL_ACCOUNT_LINKED,
          'This social account is already linked to another user',
        );
      }

      // Create social account. It only takes effect if the caller is still signed in when it is
      // written: a linked login is a permanent way into the account, so a request that was
      // already running when the account's sessions were revoked must not leave one behind.
      await writeAsLiveCaller(this.userRepository, (scope) =>
        this.socialAuthService.createOrUpdateSocialAccount(
          user.id as number,
          this.providerName,
          profile.id,
          profile.email,
          profile.raw,
          scope,
        ),
      );

      // ============================================================================
      // Audit: Record social account link
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.SOCIAL_ACCOUNT_LINKED,
          eventStatus: 'INFO',
          authMethod: this.providerName,
          // Client info automatically included from context
          metadata: {
            provider: this.providerName,
            providerEmail: profile.email || null,
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SOCIAL_ACCOUNT_LINKED audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
          provider: this.providerName,
        });
      }

      // ============================================================================
      // Audit: Record social account link
      // ============================================================================
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.SOCIAL_ACCOUNT_LINKED,
          eventStatus: 'SUCCESS',
          authMethod: this.providerName.toLowerCase(),
          // Client info automatically included from context
          metadata: {
            provider: this.providerName.toLowerCase(),
            providerEmail: profile.email || null,
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SOCIAL_ACCOUNT_LINKED audit event: ${errorMessage}`, {
          error: auditError,
          userId: user.id,
          provider: this.providerName,
        });
      }

      return { message: `${this.providerName} account linked successfully` };
    } catch (error) {
      if (error instanceof NAuthException) {
        throw error;
      }
      if (error instanceof Error) {
        throw new NAuthException(AuthErrorCode.SOCIAL_TOKEN_INVALID, `Social account linking failed: ${error.message}`);
      }
      throw new NAuthException(AuthErrorCode.SOCIAL_TOKEN_INVALID, 'Social account linking failed: Unknown error');
    }
  }

  /**
   * Get OAuth user profile from callback
   *
   * Alias for getOAuthProfile for interface compliance.
   * Delegates to the protected getOAuthProfile method.
   *
   * @param dto - HandleCallbackDTO containing code and state
   * @returns OAuth user profile
   * @protected
   */
  async getUserProfileFromCallback(dto: HandleCallbackDTO): Promise<OAuthUserProfile> {
    return this.getOAuthProfile(dto.code, dto.state, dto.profileData);
  }

  // ============================================================================
  // Protected Helper Methods
  // ============================================================================

  /**
   * Validate state parameter for CSRF protection
   */
  protected async validateState(state: string): Promise<void> {
    // ========================================================================
    // SECURITY: CSRF state MUST be one-time use
    // ========================================================================
    // The store enforces single-use semantics in a multi-server safe way.
    await this.stateStore.validateAndConsumeCsrfState(this.providerName, state);
  }

  /**
   * Generate random state for CSRF protection
   */
  protected async generateState(): Promise<string> {
    return await this.stateStore.createCsrfState(this.providerName);
  }

  /**
   * Find a user by the email a provider returned, ignoring case.
   *
   * Every other write path stores emails trimmed and lowercased, but providers return them as
   * typed (Entra commonly sends `John.Smith@Contoso.com`), and Postgres compares them
   * case-sensitively. The fallback to the provider's exact spelling finds users that releases
   * before 0.8.6 stored unnormalized, so they are matched rather than duplicated.
   *
   * @param providerEmail - Email exactly as returned by the provider
   * @returns The matching user, or null
   */
  private async findUserByProviderEmail(providerEmail: string): Promise<IUser | null> {
    const normalizedEmail = normalizeEmail(providerEmail);
    const user = (await this.userRepository.findOne({ where: { email: normalizedEmail } })) as IUser | null;
    if (user || normalizedEmail === providerEmail) {
      return user;
    }
    return (await this.userRepository.findOne({ where: { email: providerEmail } })) as IUser | null;
  }

  /**
   * Link a provider-verified email to an account that never verified it, removing every
   * credential set up before the proof. See {@link claimUnverifiedAccount}.
   *
   * @param existingUser - Account with the matching, unverified email
   * @returns The account as it is after the claim
   * @throws {NAuthException} EMAIL_EXISTS when the account changed while it was being claimed
   */
  private async claimExistingAccount(existingUser: IUser): Promise<IUser> {
    const removed = await claimUnverifiedAccount(this.userRepository, existingUser);
    const user = (await this.userRepository.findOne({ where: { id: existingUser.id } })) as IUser | null;

    if (!removed) {
      // Another login by the same owner claimed it first, or its email was changed away.
      if (user?.isEmailVerified && user.email === existingUser.email) {
        return user;
      }
      throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'This account just changed. Please sign in again.');
    }
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    this.logger?.warn?.(
      `[SocialAuth] ${this.providerName} login verified the email of an unverified account (sub: ${user.sub}). ` +
        'Credentials set up before verification were removed.',
    );

    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.EMAIL_VERIFIED,
        eventStatus: 'SUCCESS',
        authMethod: this.providerName,
        reason: 'unverified_account_claimed',
        description: 'Email verified by social login; credentials set up before verification were removed',
        metadata: { verificationMethod: 'social', provider: this.providerName, removed },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record EMAIL_VERIFIED audit event (social): ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    // Host apps mirror these fields through this hook, so they must learn the old phone is gone.
    const changedFields: Array<{ fieldName: string; oldValue: unknown; newValue: unknown }> = [
      { fieldName: 'isEmailVerified', oldValue: false, newValue: true },
    ];
    if (existingUser.phone) {
      changedFields.push({ fieldName: 'phone', oldValue: existingUser.phone, newValue: null });
    }
    if (existingUser.isPhoneVerified) {
      changedFields.push({ fieldName: 'isPhoneVerified', oldValue: true, newValue: false });
    }
    if (existingUser.mfaEnabled) {
      changedFields.push({ fieldName: 'mfaEnabled', oldValue: true, newValue: false });
    }
    const clientInfo = this.clientInfoService.get();
    await this.hookRegistry?.executeUserProfileUpdated({
      user,
      changedFields,
      updateSource: 'email_verification',
      clientInfo: {
        ipAddress: clientInfo.ipAddress,
        userAgent: clientInfo.userAgent,
        ipCountry: clientInfo.ipCountry,
        ipCity: clientInfo.ipCity,
      },
    });

    return user;
  }

  /**
   * Mark a returning user's email verified when their provider now vouches for it.
   *
   * An account created from a login the provider did not vouch for starts unverified and has to
   * enter an emailed code. If the same linked identity later comes back with the provider
   * vouching for that same address (the operator pinned the tenant, or the user verified the
   * address with the provider), the proof is as good as a code. Nothing else on the account is
   * touched: the identity is already one of its own sign-in methods.
   *
   * @param user - Account the social identity is linked to
   * @param profile - Profile returned by the provider
   * @returns The account, with `isEmailVerified` updated when it was just verified
   */
  private async markEmailVerifiedByProvider(user: IUser, profile: OAuthUserProfile): Promise<IUser> {
    if (
      !user ||
      user.isEmailVerified ||
      profile.verified !== true ||
      !profile.email ||
      !user.email ||
      normalizeEmail(profile.email) !== normalizeEmail(user.email)
    ) {
      return user;
    }

    // Conditional on the address not having changed since the account was read
    const updated = await this.userRepository.update(
      { id: user.id as number, email: user.email, isEmailVerified: false },
      { isEmailVerified: true },
    );
    if (!updated.affected) {
      return user;
    }
    user.isEmailVerified = true;

    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.EMAIL_VERIFIED,
        eventStatus: 'SUCCESS',
        authMethod: this.providerName,
        description: 'Email verified by the social provider on a returning login',
        metadata: { verificationMethod: 'social', provider: this.providerName },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record EMAIL_VERIFIED audit event (social): ${errorMessage}`, {
        error: auditError,
        userId: user.id,
      });
    }

    const clientInfo = this.clientInfoService.get();
    await this.hookRegistry?.executeUserProfileUpdated({
      user,
      changedFields: [{ fieldName: 'isEmailVerified', oldValue: false, newValue: true }],
      updateSource: 'email_verification',
      clientInfo: {
        ipAddress: clientInfo.ipAddress,
        userAgent: clientInfo.userAgent,
        ipCountry: clientInfo.ipCountry,
        ipCity: clientInfo.ipCity,
      },
    });

    return user;
  }

  /**
   * Find existing user or create new one
   *
   * Emails are matched case-insensitively and stored lowercased.
   *
   * @param profile - Profile returned by the provider
   * @param providerConfig - Provider configuration
   * @returns The linked or newly created user
   * @throws {NAuthException} EMAIL_EXISTS when the email belongs to an account that may not be auto-linked
   * @throws {NAuthException} SIGNUP_DISABLED when no user matches and signup is disabled
   */
  protected async findOrCreateUser(profile: OAuthUserProfile, providerConfig: SocialProviderConfig): Promise<IUser> {
    // First, try to find user by social account
    const socialAccount = await this.socialAuthService.findSocialAccountByProvider(this.providerName, profile.id);

    if (socialAccount) {
      const linkedUser = (socialAccount as unknown as { user?: IUser }).user as IUser;
      const user = await this.markEmailVerifiedByProvider(linkedUser, profile);
      this.reachedThroughLink.add(user);
      return user;
    }

    const existingUser = profile.email ? await this.findUserByProviderEmail(profile.email) : null;

    // ============================================================================
    // SECURITY: Safe auto-linking rules
    // ============================================================================
    // - The provider must have verified the email. A verified local email is not enough: it proves
    //   the account owner holds the address, not that this social login does.
    // - If the local email was never verified, whoever set the account up has not shown they own
    //   it, so their credentials are removed before the account is handed over.
    if (providerConfig.autoLink === true && existingUser && profile.verified === true) {
      return existingUser.isEmailVerified ? existingUser : await this.claimExistingAccount(existingUser);
    }

    // Create new user if allowSignup is enabled
    if (providerConfig.allowSignup !== false) {
      // Reaching here with a taken email means auto-linking is off or the email is unproven.
      // Email is unique, so say so instead of failing on the database constraint.
      if (existingUser) {
        throw new NAuthException(
          AuthErrorCode.EMAIL_EXISTS,
          'An account with this email already exists. Sign in to it and link this provider from your account settings.',
        );
      }

      const newProfile: OAuthUserProfile = {
        ...profile,
        email: profile.email ? normalizeEmail(profile.email) : profile.email,
      };

      this.logger?.log?.(
        `[SocialAuth] Creating user: email=${newProfile.email}, isEmailVerified=${newProfile.verified || false}`,
      );

      // ============================================================================
      // Pre-Signup Hook: Execute validation hooks before user creation
      // ============================================================================
      if (this.hookRegistry) {
        await this.hookRegistry.executePreSignup(newProfile, 'social', this.providerName, false);
      }

      const savedUser = await this.createSocialUser(
        newProfile.email || '',
        newProfile.firstName,
        newProfile.lastName,
        newProfile.verified || false,
        this.providerName,
        newProfile, // Pass profile for post-signup hook metadata
      );

      this.logger?.log?.(
        `[SocialAuth] User created: email=${savedUser.email}, isEmailVerified=${savedUser.isEmailVerified}`,
      );

      return savedUser;
    }

    throw new NAuthException(AuthErrorCode.SIGNUP_DISABLED, 'User not found and signup is disabled');
  }

  /**
   * Create a social-only user (no password)
   *
   * @param email - User email
   * @param firstName - Optional first name
   * @param lastName - Optional last name
   * @param isEmailVerified - Whether email is verified (default: true)
   * @param socialProvider - Initial social provider name
   * @param profile - Optional OAuth profile for passing to post-signup hook
   * @returns Created user
   * @protected
   */
  protected async createSocialUser(
    email: string,
    firstName?: string | null,
    lastName?: string | null,
    isEmailVerified: boolean = true,
    socialProvider?: string,
    profile?: OAuthUserProfile,
  ): Promise<IUser> {
    // Browser-detected preferences captured at redirect start and round-tripped through
    // the state store, because the browser is not part of the provider's callback request.
    // Read only here, so only a brand-new user is ever seeded — a returning social login
    // and an account link both return before reaching this method.
    const preferences = ContextStorage.getStore()
      ? ContextStorage.get<SocialSignupPreferences>(SOCIAL_SIGNUP_PREFERENCES)
      : undefined;

    const user = this.userRepository.create({
      email,
      // ?? not ||: preserve "" from provider (|| would coerce to null)
      firstName: firstName ?? null,
      lastName: lastName ?? null,
      isEmailVerified,
      hasSocialAuth: true,
      socialProviders: socialProvider ? [socialProvider] : null,
      isActive: true,
      timezone: preferences?.timezone ?? null,
      locale: preferences?.locale ?? null,
    });

    const savedUser = (await this.userRepository.save(user)) as unknown as IUser;
    this.logger?.log?.(`Social user created: ${email} (sub: ${savedUser.sub})`);

    // Flag this request as a signup so the auth response can defer MFA setup when
    // mfa.grace.skipForSignup is enabled. Guarded because direct unit-test invocation
    // runs without a ContextStorage context.
    if (ContextStorage.getStore()) {
      ContextStorage.set(SOCIAL_SIGNUP_USER_ID, savedUser.id);
    }

    // ============================================================================
    // Audit: Record account creation for social signup
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: savedUser.id,
        eventType: AuthAuditEventType.ACCOUNT_CREATED,
        eventStatus: 'INFO',
        authMethod: socialProvider ? `social-${socialProvider}` : 'social',
        // Client info automatically included from context
        metadata: {
          email: savedUser.email,
          provider: socialProvider || null,
          isEmailVerified: savedUser.isEmailVerified,
          hasSocialAuth: true,
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record ACCOUNT_CREATED audit event for social signup: ${errorMessage}`, {
        error: auditError,
        userId: savedUser.id,
      });
    }

    // ============================================================================
    // After-Signup Hook: Execute post-creation actions (non-blocking)
    // ============================================================================
    if (this.hookRegistry) {
      // Only an address the provider did not vouch for still has to be verified, and only
      // when the app requires verified emails
      const verificationMethod = this.config.signup?.verificationMethod ?? 'email';
      await this.hookRegistry.executePostSignup(savedUser, {
        requiresVerification: !isEmailVerified && (verificationMethod === 'email' || verificationMethod === 'both'),
        signupType: 'social',
        provider: socialProvider,
        socialMetadata: profile?.raw || null,
        profilePicture: profile?.picture || null,
      });
    }

    return savedUser;
  }

  /**
   * Create or update social account linkage
   *
   * @param user - User entity
   * @param profile - OAuth profile from provider
   * @protected
   */
  protected async createOrUpdateSocialAccount(user: IUser, profile: OAuthUserProfile): Promise<void> {
    if (this.reachedThroughLink.has(user)) {
      // A returning user: refresh the link the sign-in found, and never create one. If it has
      // gone, the account was claimed or the provider unlinked while this sign-in was running.
      const stillLinked = await this.socialAuthService.touchSocialAccount(
        user.id as number,
        this.providerName,
        profile.id,
        profile.email,
        profile.raw,
      );
      if (!stillLinked) {
        this.logger?.warn?.(
          `[SocialAuth] ${this.providerName} sign-in stopped: its link was removed while it was running (sub: ${user.sub})`,
        );
        throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'This account just changed. Please sign in again.');
      }
      return;
    }

    await this.socialAuthService.createOrUpdateSocialAccount(
      user.id as number,
      this.providerName,
      profile.id,
      profile.email,
      profile.raw,
    );
  }

  /**
   * Confirm the link a sign-in came in through still exists, and withdraw what the sign-in
   * issued if it does not.
   *
   * A sign-in reads the link, then creates a session. If the account is claimed by the owner of
   * its email in between, the claim removes the link and revokes the sessions it can see, but
   * not the one this sign-in creates afterwards. The link is read again after the session
   * exists, behind a lock that waits for a claim in progress, so either the claim sees and
   * revokes the session or this check sees the claim.
   *
   * @param user - User the sign-in resolved to
   * @param profile - Profile the provider returned
   * @param issued - What the sign-in produced: tokens, or a challenge session
   * @throws {NAuthException} EMAIL_EXISTS when the link no longer exists
   */
  private async assertStillLinked(
    user: IUser,
    profile: OAuthUserProfile,
    issued: { accessToken?: string; session?: string },
  ): Promise<void> {
    // A link this sign-in created itself cannot predate a claim.
    if (!this.reachedThroughLink.has(user)) {
      return;
    }
    if (await this.socialAuthService.isStillLinked(user.id as number, this.providerName, profile.id)) {
      return;
    }

    this.logger?.warn?.(
      `[SocialAuth] ${this.providerName} sign-in withdrawn: the account changed while it was running (sub: ${user.sub})`,
    );
    await this.authService.withdrawIssuedCredentials(issued, 'Account changed during sign-in');
    throw new NAuthException(AuthErrorCode.EMAIL_EXISTS, 'This account just changed. Please sign in again.');
  }

  /**
   * Create authentication response with tokens and user info
   */
  protected async createAuthResponse(user: IUser, _deviceType: 'web' | 'mobile'): Promise<AuthResponseDTO> {
    // Get actual client info from context (IP, userAgent, etc.)
    const clientInfo = this.clientInfoService.get();

    // ============================================================================
    // Account Lock Check (Admin Disabled / Rate Limit Lockout)
    // ============================================================================
    // Check if account is permanently locked (lockedUntil = NULL) or temporarily locked (lockedUntil > now)
    if (user.isLocked) {
      const now = new Date();
      const isPermanentlyLocked = user.lockedUntil === null;
      const isTemporarilyLocked = user.lockedUntil && new Date(user.lockedUntil) > now;

      if (isPermanentlyLocked || isTemporarilyLocked) {
        const lockReason = user.lockReason || 'Account is locked';
        this.logger?.warn?.(
          `Social login blocked - account locked for user: ${user.email} (sub: ${user.sub}). Reason: ${lockReason}`,
        );

        // ============================================================================
        // Audit: Record blocked login (account locked)
        // ============================================================================
        try {
          await this.auditService?.recordEvent({
            userId: user.id,
            eventType: AuthAuditEventType.LOGIN_BLOCKED,
            eventStatus: 'FAILURE',
            authMethod: this.providerName.toLowerCase(),
            reason: 'account_locked',
            description: `Social login blocked - account locked: ${lockReason}`,
            metadata: {
              provider: this.providerName.toLowerCase(),
              lockReason: user.lockReason,
              lockedAt: user.lockedAt,
              lockedUntil: user.lockedUntil,
              isPermanent: isPermanentlyLocked,
            },
          });
        } catch (auditError) {
          const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
          this.logger?.error?.(`Failed to record LOGIN_BLOCKED audit event (social, account locked): ${errorMessage}`, {
            error: auditError,
            userId: user.id,
            provider: this.providerName,
          });
        }

        throw new NAuthException(AuthErrorCode.ACCOUNT_LOCKED, lockReason, {
          lockReason: user.lockReason,
          lockedAt: user.lockedAt,
          lockedUntil: user.lockedUntil,
          isPermanent: isPermanentlyLocked,
        });
      } else {
        // Account was temporarily locked but lock has expired - unlock it
        this.logger?.debug?.(`Account lock expired for user: ${user.email} (sub: ${user.sub}), unlocking account`);
        user.isLocked = false;
        user.lockReason = null;
        user.lockedAt = null;
        user.lockedUntil = null;
        // Write only the lock columns, so nothing else on the row is overwritten with stale values
        await this.userRepository.update(user.id as number, {
          isLocked: false,
          lockReason: null,
          lockedAt: null,
          lockedUntil: null,
        });
      }
    }

    // ============================================================================
    // Audit: Record login attempt for social authentication
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.LOGIN_ATTEMPT,
        eventStatus: 'INFO',
        authMethod: this.providerName.toLowerCase(),
        description: `${this.providerName} OAuth token validated`,
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record LOGIN_ATTEMPT audit event for social login: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
        provider: this.providerName,
      });
    }

    // ============================================================================
    // Check for Required Challenges BEFORE creating session
    // ============================================================================
    // A user created earlier in this same request is a social signup, not a login
    const isSignup = ContextStorage.get<number>(SOCIAL_SIGNUP_USER_ID) === user.id;

    const response = await this.challengeHelper.determineAuthResponse({
      user,
      config: this.config,
      deviceToken: clientInfo.deviceToken,
      isSocialLogin: true,
      skipMFAVerification: false,
      authProvider: this.providerName.toLowerCase(), // e.g., 'google', 'facebook', 'apple'
      isSignup,
    });

    if (response.challengeName) {
      this.logger?.log?.(`Challenge required for social auth user ${user.sub}: ${response.challengeName}`);
      // Record SOCIAL_LOGIN event even when challenge is required
      try {
        await this.auditService?.recordEvent({
          userId: user.id,
          eventType: AuthAuditEventType.SOCIAL_LOGIN,
          eventStatus: 'INFO',
          authMethod: this.providerName.toLowerCase(),
          metadata: {
            provider: this.providerName.toLowerCase(),
            challengeRequired: response.challengeName,
          },
        });
      } catch (auditError) {
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SOCIAL_LOGIN audit event (challenge): ${errorMessage}`, {
          error: auditError,
          userId: user.id,
          provider: this.providerName,
        });
      }
      return response;
    }

    // ============================================================================
    // No challenges - determineAuthResponse already created session and tokens
    // Just record SOCIAL_LOGIN audit event and return the response
    // ============================================================================
    // ============================================================================
    // No challenges - determineAuthResponse already created session and tokens
    // Just record SOCIAL_LOGIN audit event and return the response
    // ============================================================================

    // Determine trusted device status from the auth response.
    // WHY: `determineAuthResponse()` already computed device trust using request context (ClientInfoService).
    // Re-checking here can drift (e.g., due to repository/adapter differences), so reuse the computed result.
    const isTrustedDevice = response.trusted === true;

    // Record SOCIAL_LOGIN audit event
    try {
      await this.auditService?.recordEvent({
        userId: user.id,
        eventType: AuthAuditEventType.SOCIAL_LOGIN,
        eventStatus: 'SUCCESS',
        authMethod: this.providerName.toLowerCase(),
        metadata: {
          provider: this.providerName.toLowerCase(),
          trustedDevice: isTrustedDevice,
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record SOCIAL_LOGIN audit event: ${errorMessage}`, {
        error: auditError,
        userId: user.id,
        provider: this.providerName,
      });
    }

    // Return the response with session and tokens already created by determineAuthResponse
    return response;
  }
}
