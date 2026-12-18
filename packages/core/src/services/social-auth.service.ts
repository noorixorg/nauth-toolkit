import { EntityManager, Repository } from 'typeorm';
import { IUser, ISocialAccount } from '../interfaces/entities.interface';
import { BaseUser, BaseSocialAccount } from '../entities';
import { AuthService } from './auth.service';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';
import { NAuthLogger } from '../utils/nauth-logger';
import { ChangePasswordDTO } from '../dto/change-password.dto';
import { ContextStorage } from '../utils/context-storage';
import { SocialProviderRegistry } from './social-provider-registry.service';
import {
  LinkSocialAccountDTO,
  LinkSocialAccountResponseDTO,
  GetLinkedAccountsDTO,
  GetLinkedAccountsResponseDTO,
  UnlinkSocialAccountDTO,
  UnlinkSocialAccountResponseDTO,
  CanSetPasswordResponseDTO,
  SetPasswordForSocialUserDTO,
  SetPasswordForSocialUserResponseDTO,
} from '../dto/social-auth.dto';
import { ensureValidatedDto } from '../utils/dto-validator';
import { RepositoryScope, existsLocked, unscoped } from './caller-liveness';

/**
 * Social Auth Service
 *
 * Service for managing social authentication accounts and their relationships.
 * This service provides:
 * - Social account linking/unlinking
 * - Account management for social users
 * - Password management for social-only users
 * - Querying linked accounts
 *
 * **Note:** For OAuth authentication flows (login/signup), use `SocialRedirectHandler`
 * or the frontend SDK's `loginWithSocial()` method.
 *
 * **Optional Feature:** Only available when social auth provider modules are imported.
 *
 * **Usage:**
 * ```typescript
 * // NestJS
 * imports: [
 *   AuthModule.forRoot(config),
 *   GoogleSocialAuthModule,  // Enables Google OAuth
 *   AppleSocialAuthModule,   // Enables Apple Sign In
 * ]
 *
 * // Then inject and use
 * constructor(private socialAuthService: SocialAuthService) {}
 *
 * const result = await this.socialAuthService.linkSocialAccount({ userId, provider, code, state });
 * const accounts = await this.socialAuthService.getLinkedAccounts({ userId });
 * ```
 */
export class SocialAuthService {
  /**
   * Get current user from authenticated context
   *
   * @returns Current authenticated user
   * @throws {NAuthException} If user not found in context
   */
  private getCurrentUserOrThrow(): IUser {
    const currentUser = ContextStorage.get<IUser>('CURRENT_USER');
    if (!currentUser) {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Authentication required');
    }
    return currentUser;
  }

  constructor(
    private readonly providerRegistry: SocialProviderRegistry,
    private readonly userRepository: Repository<BaseUser>,
    private readonly socialAccountRepository: Repository<BaseSocialAccount>,
    private readonly authService: AuthService | null, // Can be null to break circular dependency
    private readonly logger: NAuthLogger,
    private readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
  ) {}

  // ============================================================================
  // Social Authentication Methods
  // ============================================================================

  /**
   * Link social account to existing authenticated user
   *
   * Connects a social provider to an already logged-in user's account.
   * User must be authenticated before calling this method.
   *
   * @param dto - Request DTO containing userId, provider, code, and state
   * @returns Response DTO with success message and provider name
   * @throws {NAuthException} SOCIAL_ALREADY_LINKED, NOT_FOUND, etc.
   *
   * @example
   * ```typescript
   * const dto = {
   *   userId: user.sub,
   *   provider: 'apple',
   *   code: req.query.code,
   *   state: req.query.state
   * };
   * const result = await socialAuthService.linkSocialAccount(dto);
   * ```
   */
  async linkSocialAccount(dto: LinkSocialAccountDTO): Promise<LinkSocialAccountResponseDTO> {
    dto = await ensureValidatedDto(LinkSocialAccountDTO, dto);
    // Get user from authenticated context
    const currentUser = this.getCurrentUserOrThrow();
    const { provider, code, state } = dto;
    const providerInstance = this.providerRegistry.getProvider(provider);
    const result = await providerInstance.linkAccount(currentUser.sub, code, state);
    return { ...result, provider };
  }

  /**
   * List available social auth providers
   *
   * Returns names of all registered and enabled social auth providers.
   * Useful for displaying available login options in the UI.
   *
   * @returns Array of provider names (e.g., ['google', 'apple', 'facebook'])
   *
   * @example
   * ```typescript
   * const providers = socialAuthService.listAvailableProviders();
   * // Display social login buttons based on available providers
   * ```
   */
  listAvailableProviders(): string[] {
    return this.providerRegistry.listProviders();
  }

  // ============================================================================
  // Social Account Management Methods
  // ============================================================================

  /**
   * Get linked social accounts for a user
   *
   * @param dto - Request DTO containing userId
   * @returns Response DTO with array of linked social accounts
   * @throws {NAuthException} NOT_FOUND when user is not found
   *
   * @example
   * ```typescript
   * const dto = { userId: 'user-uuid' };
   * const accounts = await socialAuthService.getLinkedAccounts(dto);
   * console.log(accounts.accounts); // [{ provider: 'google', ... }]
   * ```
   */
  async getLinkedAccounts(dto: GetLinkedAccountsDTO): Promise<GetLinkedAccountsResponseDTO> {
    dto = await ensureValidatedDto(GetLinkedAccountsDTO, dto);
    // Get user from authenticated context (already has id)
    const currentUser = this.getCurrentUserOrThrow();

    const socialAccounts = (await this.socialAccountRepository.find({
      where: { userId: currentUser.id },
      order: { linkedAt: 'DESC' },
    })) as ISocialAccount[];

    return {
      accounts: socialAccounts.map((account) => ({
        provider: account.provider,
        providerEmail: account.providerEmail || undefined,
        linkedAt: account.linkedAt,
        lastUsedAt: account.lastUsedAt || undefined,
      })),
    };
  }

  /**
   * Unlink social account from user
   *
   * @param dto - Request DTO containing userId and provider
   * @returns Response DTO with success message
   * @throws {NAuthException} NOT_FOUND when user or account is not found
   *
   * @example
   * ```typescript
   * const dto = { userId: 'user-uuid', provider: 'google' };
   * await socialAuthService.unlinkSocialAccount(dto);
   * ```
   */
  async unlinkSocialAccount(dto: UnlinkSocialAccountDTO): Promise<UnlinkSocialAccountResponseDTO> {
    dto = await ensureValidatedDto(UnlinkSocialAccountDTO, dto);
    // Get user from authenticated context (already has id)
    const currentUser = this.getCurrentUserOrThrow();
    const { provider } = dto;

    const socialAccount = (await this.socialAccountRepository.findOne({
      where: { userId: currentUser.id, provider },
    })) as ISocialAccount | null;

    if (!socialAccount) {
      throw new NAuthException(
        AuthErrorCode.SOCIAL_ACCOUNT_NOT_FOUND,
        `${provider} account is not linked to this user`,
      );
    }

    // Delete social account
    await this.socialAccountRepository.remove(socialAccount);

    // Update user's social auth flags
    await this.updateUserSocialFlags(currentUser.id);

    // ============================================================================
    // Audit: Record social account unlink
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: currentUser.id,
        eventType: AuthAuditEventType.SOCIAL_ACCOUNT_UNLINKED,
        eventStatus: 'INFO',
        authMethod: provider,
        // Client info automatically included from context
        metadata: {
          provider,
          providerEmail: socialAccount.providerEmail || null,
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record SOCIAL_ACCOUNT_UNLINKED audit event: ${errorMessage}`, {
        error: auditError,
        userId: currentUser.id,
        provider,
      });
    }

    return { message: `${provider} account unlinked successfully` };
  }

  /**
   * Check if user can set a password
   * Users with social-only accounts can set passwords
   *
   * @param dto - Request DTO containing userId
   * @returns Response DTO indicating whether user can set password
   *
   * @example
   * ```typescript
   * const dto = { userId: 'user-uuid' };
   * const result = await socialAuthService.canSetPassword(dto);
   * if (result.canSetPassword) {
   *   // Allow user to set password
   * }
   * ```
   */
  async canSetPassword(): Promise<CanSetPasswordResponseDTO> {
    const currentUser = ContextStorage.get<IUser>('CURRENT_USER');
    if (!currentUser) {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Authentication required');
    }

    const user = (await this.userRepository.findOne({ where: { sub: currentUser.sub } })) as IUser | null;
    if (!user) {
      return { canSetPassword: false };
    }

    // User can set password if they don't have one (social-only account)
    return { canSetPassword: !user.passwordHash };
  }

  /**
   * Set password for social-only user
   *
   * @param dto - Request DTO containing userId and password
   * @returns Response DTO with success message
   * @throws {NAuthException} NOT_FOUND when user is not found
   * @throws {NAuthException} VALIDATION_FAILED when user already has a password
   *
   * @example
   * ```typescript
   * const dto = { userId: 'user-uuid', password: 'newpassword' };
   * await socialAuthService.setPasswordForSocialUser(dto);
   * ```
   */
  async setPasswordForSocialUser(dto: SetPasswordForSocialUserDTO): Promise<SetPasswordForSocialUserResponseDTO> {
    dto = await ensureValidatedDto(SetPasswordForSocialUserDTO, dto);
    const { password } = dto;
    const currentUser = ContextStorage.get<IUser>('CURRENT_USER');
    if (!currentUser) {
      throw new NAuthException(AuthErrorCode.FORBIDDEN, 'Authentication required');
    }

    const user = await this.userRepository.findOne({ where: { sub: currentUser.sub } });
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    if (user.passwordHash) {
      throw new NAuthException(AuthErrorCode.VALIDATION_FAILED, 'User already has a password', {
        field: 'password',
      });
    }

    // Use AuthService to set password (includes validation and hashing)
    // For social-only users, we bypass old password validation since they don't have one
    if (!this.authService) {
      throw new NAuthException(
        AuthErrorCode.INTERNAL_ERROR,
        'AuthService is not available. This is a configuration error.',
      );
    }
    const changePasswordDto = new ChangePasswordDTO();
    changePasswordDto.oldPassword = ''; // Social-only users don't have a password
    changePasswordDto.newPassword = password;
    await this.authService.changePassword(changePasswordDto);

    return { message: 'Password set successfully' };
  }

  /**
   * Find social account by provider and provider ID
   *
   * @param provider - Provider name (e.g., 'google', 'apple')
   * @param providerId - Provider user ID
   * @returns Social account with user relation, or null
   * @internal - For use by BaseSocialAuthProviderService
   */
  async findSocialAccountByProvider(provider: string, providerId: string): Promise<ISocialAccount | null> {
    return (await this.socialAccountRepository.findOne({
      where: { provider, providerId },
      relations: ['user'],
    })) as ISocialAccount | null;
  }

  /**
   * Find social account by user ID and provider
   *
   * @param userId - User ID (internal)
   * @param provider - Provider name
   * @returns Social account or null
   * @internal - For use by BaseSocialAuthProviderService
   */
  async findSocialAccountByUser(userId: number, provider: string): Promise<ISocialAccount | null> {
    return (await this.socialAccountRepository.findOne({
      where: { userId, provider },
    })) as ISocialAccount | null;
  }

  /**
   * Create or update social account
   *
   * @param userId - User ID (internal)
   * @param provider - Provider name
   * @param providerId - Provider user ID
   * @param providerEmail - Provider email
   * @param metadata - Optional raw profile data
   * @param scope - Repository scope, when the write is part of a caller's transaction
   * @internal - For use by BaseSocialAuthProviderService
   */
  async createOrUpdateSocialAccount(
    userId: number,
    provider: string,
    providerId: string,
    providerEmail?: string | null,
    metadata?: Record<string, unknown>,
    scope: RepositoryScope = unscoped,
  ): Promise<void> {
    const accounts = scope(this.socialAccountRepository);
    const existingAccount = (await accounts.findOne({ where: { userId, provider } })) as ISocialAccount | null;

    if (existingAccount) {
      // Update existing account. Only the columns that change: saving the copy read above would
      // re-create a link that was removed in between.
      await accounts.update({ id: existingAccount.id }, {
        providerEmail: providerEmail || null,
        lastUsedAt: new Date(),
        metadata: metadata || null,
      } as Record<string, unknown>);
    } else {
      // Create new account
      const socialAccount = accounts.create({
        userId,
        provider,
        providerId,
        providerEmail: providerEmail || null,
        linkedAt: new Date(),
        lastUsedAt: new Date(),
        metadata: metadata || null,
      });

      if (scope !== unscoped) {
        // Inside a transaction a failed insert aborts it, so there is nothing to recover from.
        await accounts.save(socialAccount);
      } else {
        try {
          await accounts.save(socialAccount);
        } catch (error) {
          // A parallel login by the same person may have saved this link first. That is the
          // outcome we wanted; anything else is a real failure.
          const saved = (await accounts.findOne({
            where: { userId, provider, providerId },
          })) as ISocialAccount | null;
          if (!saved) {
            throw error;
          }
        }
      }
    }

    // Update user's social auth flags
    await this.updateUserSocialFlags(userId, scope);
  }

  /**
   * Record that an existing link was just used to sign in.
   *
   * Updates the link and nothing else, so a link that was removed after the sign-in found it
   * (the account was claimed, or the user unlinked it) is not created again.
   *
   * @param userId - User ID (internal) the link belongs to
   * @param provider - Provider name
   * @param providerId - Provider user ID
   * @param providerEmail - Email the provider reported on this sign-in
   * @param metadata - Optional raw profile data
   * @returns Whether the link still exists
   * @internal - For use by BaseSocialAuthProviderService
   */
  async touchSocialAccount(
    userId: number,
    provider: string,
    providerId: string,
    providerEmail?: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<boolean> {
    const result = await this.socialAccountRepository.update({ userId, provider, providerId }, {
      providerEmail: providerEmail || null,
      lastUsedAt: new Date(),
      metadata: metadata || null,
    } as Record<string, unknown>);
    if (!result.affected) {
      return false;
    }

    // Keep the user's provider flags in step with the links that exist, as every sign-in has
    // always done.
    await this.updateUserSocialFlags(userId);
    return true;
  }

  /**
   * Confirm a provider identity is still linked to a user, once any change to the account that
   * is in progress has finished.
   *
   * The user row is read under a shared lock first. A claim of the account takes that row
   * before it removes anything, so this waits for a claim that is mid-transaction and then sees
   * its result, instead of reading the link a moment before it is deleted.
   *
   * @param userId - User ID (internal)
   * @param provider - Provider name
   * @param providerId - Provider user ID
   * @returns Whether the link exists
   * @internal - For use by BaseSocialAuthProviderService
   */
  async isStillLinked(userId: number, provider: string, providerId: string): Promise<boolean> {
    const manager = this.userRepository.manager as EntityManager | undefined;
    if (typeof manager?.transaction !== 'function') {
      return (await this.socialAccountRepository.findOne({ where: { userId, provider, providerId } })) !== null;
    }

    return await manager.transaction(async (trx) => {
      const userExists = await existsLocked(trx.getRepository<BaseUser>(this.userRepository.target), { id: userId });
      if (!userExists) {
        return false;
      }
      return await existsLocked(trx.getRepository<BaseSocialAccount>(this.socialAccountRepository.target), {
        userId,
        provider,
        providerId,
      });
    });
  }

  /**
   * Update user's social authentication flags
   *
   * @param userId - User ID (internal)
   * @param scope - Repository scope, when the write is part of a caller's transaction
   * @internal - For use by BaseSocialAuthProviderService
   */
  async updateUserSocialFlags(userId: number, scope: RepositoryScope = unscoped): Promise<void> {
    const socialAccounts = (await scope(this.socialAccountRepository).find({
      where: { userId },
    })) as ISocialAccount[];

    const providers = socialAccounts?.map((account) => account.provider) || [];
    const hasSocialAuth = socialAccounts && socialAccounts.length > 0;

    // Write these two columns and no others. Saving the whole row would write back a copy read
    // a moment earlier, and so undo a password change or an account claim that landed in between.
    await scope(this.userRepository).update(
      { id: userId },
      { hasSocialAuth, socialProviders: providers.length > 0 ? providers : null },
    );
  }
}
