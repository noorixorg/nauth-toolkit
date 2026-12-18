import * as crypto from 'crypto';
import { ISession, IUser } from '../interfaces/entities.interface';
import { Repository, LessThan, MoreThan, In } from 'typeorm';
import { BaseSession } from '../entities';
import { StorageAdapter } from '../interfaces/storage-adapter.interface';
import { InternalAuthAuditService as AuthAuditService } from './auth-audit.service';
import { AuthAuditEventType } from '../enums/auth-audit-event-type.enum';
import { ClientInfoService } from './client-info.service';
import { NAuthLogger } from '../utils/nauth-logger';
import { NAuthConfig } from '../interfaces/config.interface';
import { NAuthException } from '../exceptions/nauth.exception';
import { AuthErrorCode } from '../enums/error-codes.enum';

/**
 * Session Service
 *
 * Manages user sessions and device tracking including:
 * - Creating new sessions with device information
 * - Finding sessions by ID or refresh token
 * - Updating session activity and tokens (rotation)
 * - Revoking individual or all user sessions
 * - Token family management for reuse detection
 * - Token reuse detection with storage tracking
 * - Cleanup of expired sessions
 *
 * Security Features:
 * - Token family tracking for reuse detection
 * - Used refresh token tracking (prevents reuse attacks)
 * - Session expiration management
 * - Device fingerprinting support
 * - Revocation with reason tracking
 * - Activity timestamp updates
 *
 * @example
 * ```typescript
 * // Create session
 * const session = await sessionService.createSession({
 *   userId: user.id, // Internal ID (integer)
 *   accessTokenHash: 'hash1',
 *   refreshTokenHash: 'hash2',
 *   tokenFamily: 'family-abc',
 *   // Client info (ipAddress, userAgent, etc.) automatically extracted from ClientInfoService
 *   expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
 * });
 *
 * // Revoke all user sessions (global signout)
 * const revokedCount = await sessionService.revokeAllUserSessions(
 *   user.id, // Internal ID (integer)
 *   'User requested global signout'
 * );
 * ```
 */
export class SessionService {
  constructor(
    private readonly sessionRepository: Repository<BaseSession>,
    private readonly storageAdapter: StorageAdapter,
    private readonly clientInfoService: ClientInfoService,
    private readonly config: NAuthConfig,
    private readonly logger: NAuthLogger,
    private readonly auditService?: AuthAuditService, // Optional - audit trail service (enabled via config.auditLogs.enabled)
  ) {}

  /**
   * Calculate session expiration date from config
   *
   * Parses session.maxLifetime config (e.g., '30d', '7d', '5h') and returns
   * the expiration Date. Defaults to 30 days if not configured.
   *
   * @returns Session expiration date
   */
  getSessionExpirationDate(): Date {
    const maxLifetime = this.config.session?.maxLifetime || '30d';
    const expiresInSeconds = this.parseMaxLifetime(maxLifetime);
    return new Date(Date.now() + expiresInSeconds * 1000);
  }

  /**
   * Parse maxLifetime from string or number
   *
   * @param maxLifetime - Max lifetime (e.g., '30d', '7d', '5h', 2592000)
   * @returns Max lifetime in seconds
   * @private
   */
  private parseMaxLifetime(maxLifetime: string | number): number {
    if (typeof maxLifetime === 'number') {
      return maxLifetime;
    }

    // Parse time strings (e.g., '15m', '1h', '30d')
    const units: Record<string, number> = {
      s: 1,
      m: 60,
      h: 3600,
      d: 86400,
    };

    const match = maxLifetime.match(/^(\d+)([smhd])$/);
    if (!match) {
      this.logger?.warn?.(`Invalid session.maxLifetime format: ${maxLifetime}. Using default 30 days.`);
      return 30 * 86400; // Default to 30 days in seconds
    }

    const [, value, unit] = match;
    return parseInt(value, 10) * units[unit];
  }

  /**
   * Create a new session
   *
   * Creates a session record with token hashes, device information,
   * and expiration time. Used during login and signup.
   *
   * @param data - Session creation data
   * @param data.userId - Internal user ID (integer, not sub)
   * @param data.accessTokenHash - SHA-256 hash of access token
   * @param data.refreshTokenHash - SHA-256 hash of refresh token
   * @param data.tokenFamily - Token family ID for rotation detection
   * @param data.deviceId - Optional device identifier (UUID). Auto-generated if not provided.
   * @param data.deviceName - Optional device name. Falls back to parsed value from ClientInfoService if not provided.
   * @param data.deviceType - Optional device type (mobile, desktop, tablet). Falls back to parsed value from ClientInfoService if not provided.
   * @param data.expiresAt - Session expiration date
   * @remarks Client info (ipAddress, ipCountry, ipCity, userAgent, platform, browser) is automatically extracted from ClientInfoService context
   * @param data.isTrustedDevice - Whether device is trusted (may skip MFA)
   * @param data.authMethod - Authentication method: 'password', 'google', 'facebook', 'github', etc.
   * @returns Created session
   *
   * @example
   * ```typescript
   * const session = await sessionService.createSession({
   *   userId: user.id, // Internal ID (integer)
   *   accessTokenHash: jwtService.hashToken(accessToken),
   *   refreshTokenHash: jwtService.hashToken(refreshToken),
   *   tokenFamily: jwtService.generateTokenFamily(),
   *   // Client info (ipAddress, userAgent, etc.) automatically extracted from ClientInfoService
   *   expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
   * });
   * ```
   */
  async createSession(data: {
    userId: number; // Internal user ID (integer)
    accessTokenHash: string;
    refreshTokenHash: string;
    tokenFamily: string;
    deviceId?: string;
    deviceName?: string; // Optional - falls back to parsed value from ClientInfoService
    deviceType?: string; // Optional - falls back to parsed value from ClientInfoService
    // Client info (ipAddress, ipCountry, ipCity, userAgent) automatically extracted from ClientInfoService
    expiresAt: Date;
    isTrustedDevice?: boolean;
    authMethod?: string; // Authentication method: 'password', 'google', 'facebook', etc.
  }): Promise<ISession> {
    // ============================================================================
    // Session Limit Enforcement (maxConcurrent)
    // ============================================================================
    const maxConcurrent = this.config.session?.maxConcurrent;
    if (maxConcurrent && maxConcurrent > 0) {
      // Count active sessions for this user (not revoked and not expired)
      const now = new Date();
      // Fetch only IDs of active sessions ordered by oldest activity
      const activeIds: Array<{ id: number }> = (await this.sessionRepository.find({
        select: ['id'],
        where: { userId: data.userId, isRevoked: false, expiresAt: MoreThan(now) },
        order: { lastActivityAt: 'ASC' },
      })) as unknown as Array<{ id: number }>;

      if (activeIds.length >= maxConcurrent) {
        // Revoke oldest sessions to make room for new one (bulk update)
        const toRevokeCount = activeIds.length - maxConcurrent + 1;
        const idsToRevoke = activeIds.slice(0, toRevokeCount).map((s) => s.id);

        if (idsToRevoke.length > 0) {
          const nowTs = new Date();
          const result = await this.sessionRepository.update(
            { id: In(idsToRevoke) },
            { isRevoked: true, revokedAt: nowTs, revokeReason: 'Max concurrent sessions exceeded' },
          );

          const affected = result.affected || idsToRevoke.length;
          if (affected > 0) {
            // Single summary audit event
            try {
              await this.auditService?.recordEvent({
                userId: data.userId,
                eventType: AuthAuditEventType.SESSION_REVOKED,
                eventStatus: 'INFO',
                reason: 'Max concurrent sessions exceeded',
                description: `Revoked ${affected} session(s) due to max concurrent sessions limit`,
                metadata: {
                  revokedCount: affected,
                  sessionIds: idsToRevoke,
                },
              });
            } catch (auditError) {
              const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
              this.logger?.error?.(`Failed to record SESSION_REVOKED summary event: ${errorMessage}`, {
                error: auditError,
                userId: data.userId,
              });
            }
          }
        }
      }
    }
    // ============================================================================
    // Get client info from context (transparent access - no parameters needed)
    // ============================================================================
    // Client info is automatically extracted by ClientInfoInterceptor and stored in context
    // This includes parsed user agent info (platform, browser, deviceType, deviceName)
    // This allows SessionService to access IP, userAgent, etc. without requiring them as parameters
    const clientInfo = this.clientInfoService.get();

    // ============================================================================
    // Use parsed device information from ClientInfoService (already parsed by interceptor)
    // ============================================================================
    // ClientInfoService already parsed the user agent in the interceptor
    // Use provided values or fall back to parsed values from context
    const deviceType = data.deviceType || clientInfo.deviceType || null;
    const deviceName = data.deviceName || clientInfo.deviceName || null;
    const platform = clientInfo.platform || null;
    const browser = clientInfo.browser || null;

    // ============================================================================
    // Generate deviceId if not provided
    // ============================================================================
    // DeviceId is a unique UUID that identifies a specific browser/device
    // It's used for trusted device tracking and MFA "remember device" features
    // In browser contexts, this should be stored in localStorage/sessionStorage
    // and sent with each login request to maintain continuity
    let deviceId = data.deviceId;
    if (!deviceId) {
      const crypto = await import('crypto');
      deviceId = crypto.randomUUID();
    }

    // Debug: Log what we're about to save
    if (!clientInfo.ipLatitude || !clientInfo.ipLongitude) {
      this.logger?.warn?.(
        `[SessionService] Creating session WITHOUT coordinates: ` +
          `IP=${clientInfo.ipAddress}, country=${clientInfo.ipCountry}, city=${clientInfo.ipCity}, ` +
          `lat=${clientInfo.ipLatitude}, lon=${clientInfo.ipLongitude}`,
      );
    } else {
      this.logger?.debug?.(
        `[SessionService] Creating session WITH coordinates: ` +
          `IP=${clientInfo.ipAddress}, ${clientInfo.ipCity}, ${clientInfo.ipCountry} ` +
          `(${clientInfo.ipLatitude}, ${clientInfo.ipLongitude})`,
      );
    }

    const session = this.sessionRepository.create({
      userId: data.userId,
      accessTokenHash: data.accessTokenHash,
      refreshTokenHash: data.refreshTokenHash,
      tokenFamily: data.tokenFamily,
      deviceId,
      deviceName,
      deviceType,
      // Client info automatically extracted from ClientInfoService (transparent access)
      ipAddress: clientInfo.ipAddress || null,
      ipCountry: clientInfo.ipCountry || null,
      ipCity: clientInfo.ipCity || null,
      ipLatitude: clientInfo.ipLatitude || null,
      ipLongitude: clientInfo.ipLongitude || null,
      userAgent: clientInfo.userAgent || null,
      platform,
      browser,
      authMethod: data.authMethod || null,
      expiresAt: data.expiresAt,
      isTrustedDevice: data.isTrustedDevice || false,
      lastActivityAt: new Date(),
    });

    const savedSession = (await this.sessionRepository.save(session)) as unknown as ISession;

    // ============================================================================
    // Audit: Record session creation
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: data.userId,
        eventType: AuthAuditEventType.SESSION_CREATED,
        eventStatus: 'INFO',
        sessionId: savedSession.id,
        authMethod: data.authMethod || null,
        // Client info automatically included from context
        metadata: {
          deviceId: savedSession.deviceId,
          deviceName: savedSession.deviceName,
          deviceType: savedSession.deviceType,
          trustedDevice: savedSession.isTrustedDevice,
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record SESSION_CREATED audit event: ${errorMessage}`, {
        error: auditError,
        userId: data.userId,
        sessionId: savedSession.id,
      });
    }

    return savedSession;
  }

  /**
   * Find session by ID
   * @param sessionId - Session ID (can be string from JWT or number)
   */
  async findById(sessionId: string | number): Promise<ISession | null> {
    return (await this.sessionRepository.findOne({
      where: { id: typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId },
    })) as ISession | null;
  }

  /**
   * Find session by ID with minimal fields (hot-path)
   * @param sessionId - Session ID (string or number)
   */
  async findByIdLight(
    sessionId: string | number,
  ): Promise<Pick<ISession, 'id' | 'version' | 'isRevoked' | 'expiresAt' | 'userId' | 'authMethod'> | null> {
    const id = typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId;
    // Select minimal session fields to reduce DB payload
    const record = (await this.sessionRepository.findOne({
      select: ['id', 'version', 'isRevoked', 'expiresAt', 'userId', 'authMethod'],
      where: { id },
    })) as unknown as ISession | null;

    if (!record) return null;
    const versionValue = (record as unknown as { version?: number }).version ?? (undefined as unknown as number);
    const light = {
      id: record.id,
      version: versionValue,
      isRevoked: record.isRevoked,
      expiresAt: record.expiresAt,
      userId: record.userId,
      authMethod: record.authMethod ?? null,
    } as unknown as Pick<ISession, 'id' | 'version' | 'isRevoked' | 'expiresAt' | 'userId' | 'authMethod'>;
    return light;
  }

  /**
   * Load session light + user auth context in a single DB query (hot-path)
   *
   * WHY:
   * - Normal request authentication performs:
   *   1) session validation query
   *   2) user load query
   *   3) optional session revalidation query (TOCTOU protection)
   * - This method safely collapses (1) + (2) into a single query while keeping (3) available.
   *
   * Security:
   * - Returns a sanitized user object (no passwordHash/totpSecret/backupCodes/passwordHistory)
   * - Enforces user active status (throws ACCOUNT_INACTIVE)
   *
   * @param sessionId - Session ID (string or number)
   * @returns Session light + safe user object, or null if session not found
   * @throws {NAuthException} When user is missing/inactive (data integrity / security)
   *
   * @example
   * ```typescript
   * const ctx = await sessionService.findAuthContextBySessionId('123');
   * if (ctx) {
   *   console.log(ctx.session.id, ctx.user.sub);
   * }
   * ```
   */
  async findAuthContextBySessionId(sessionId: string | number): Promise<{
    session: Pick<ISession, 'id' | 'version' | 'isRevoked' | 'expiresAt' | 'userId' | 'authMethod'>;
    user: IUser;
  } | null> {
    const id = typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId;

    // ============================================================================
    // Single-query session + user load
    // ============================================================================
    // NOTE:
    // - Uses LEFT JOIN so we can detect data integrity issues (session exists but user missing)
    //   and return a precise error, rather than silently treating it as "session not found".
    const qb = this.sessionRepository
      .createQueryBuilder('session')
      .leftJoinAndSelect('session.user', 'user')
      .where('session.id = :id', { id })
      .select([
        // Session light fields
        'session.id',
        'session.version',
        'session.isRevoked',
        'session.expiresAt',
        'session.userId',
        'session.authMethod',

        // User auth-context fields (match UserService.getUserForAuthContext behavior)
        'user.id',
        'user.sub',
        'user.username',
        'user.firstName',
        'user.lastName',
        'user.timezone',
        'user.locale',
        'user.email',
        'user.phone',
        'user.passwordHash', // used only to compute hasPasswordHash; removed before returning
        'user.passwordChangedAt',
        'user.mustChangePassword',
        'user.isEmailVerified',
        'user.isPhoneVerified',
        'user.isActive',
        'user.isLocked',
        'user.lockReason',
        'user.lockedAt',
        'user.lockedUntil',
        'user.failedLoginAttempts',
        'user.lastFailedLoginAt',
        'user.lastLoginAt',
        'user.lastLoginIp',
        'user.mfaEnabled',
        'user.mfaMethods',
        'user.mfaEnforcedAt',
        // NOTE: Intentionally NOT selecting: user.totpSecret, user.backupCodes, user.passwordHistory
        'user.preferredMfaMethod',
        'user.mfaExempt',
        'user.mfaExemptReason',
        'user.mfaExemptGrantedAt',
        'user.mfaExemptGrantedBy',
        'user.hasSocialAuth',
        'user.socialProviders',
        'user.metadata',
        'user.createdAt',
        'user.updatedAt',
        'user.deletedAt',
      ]);

    const record = (await qb.getOne()) as unknown as
      | (Pick<ISession, 'id' | 'version' | 'isRevoked' | 'expiresAt' | 'userId' | 'authMethod'> & {
          user?: (IUser & { passwordHash?: string | null }) | null;
        })
      | null;

    if (!record) return null;

    const user = record.user;
    if (!user) {
      throw new NAuthException(AuthErrorCode.NOT_FOUND, 'User not found');
    }

    if (!user.isActive) {
      throw new NAuthException(AuthErrorCode.ACCOUNT_INACTIVE, 'Account is not active');
    }

    const safeUser = this.buildSafeUserForAuthContext(user);

    return {
      session: {
        id: record.id,
        version: record.version,
        isRevoked: record.isRevoked,
        expiresAt: record.expiresAt,
        userId: record.userId,
        authMethod: record.authMethod ?? null,
      },
      user: safeUser,
    };
  }

  /**
   * Build a safe user object for request auth context
   *
   * Removes secrets and computes `hasPasswordHash` while ensuring `passwordHash`
   * never escapes the hot-path request context.
   *
   * @param user - User entity (may include passwordHash)
   * @returns Sanitized user object
   * @private
   */
  private buildSafeUserForAuthContext(user: IUser & { passwordHash?: string | null }): IUser {
    const hasPasswordHash = user.hasPasswordHash !== undefined ? user.hasPasswordHash : Boolean(user.passwordHash);

    const safeUser = {
      ...user,
      hasPasswordHash,
    } as IUser;

    // Remove sensitive fields defensively (even if not selected in the query)
    delete (safeUser as unknown as { passwordHash?: string | null }).passwordHash;
    delete (safeUser as unknown as { totpSecret?: string | null }).totpSecret;
    delete (safeUser as unknown as { backupCodes?: string[] | null }).backupCodes;
    delete (safeUser as unknown as { passwordHistory?: string[] | null }).passwordHistory;

    return safeUser;
  }

  /**
   * Find session by refresh token hash
   */
  async findByRefreshToken(refreshTokenHash: string): Promise<ISession | null> {
    return (await this.sessionRepository.findOne({
      select: ['id', 'userId', 'isRevoked', 'tokenFamily', 'expiresAt'],
      where: { refreshTokenHash, isRevoked: false },
    })) as ISession | null;
  }

  /**
   * Find all active sessions for a user
   *
   * Expired sessions are excluded as well as revoked ones: nothing prunes expired rows,
   * so a session-management list built from this would otherwise grow without bound and
   * offer the user dead sessions to sign out of.
   *
   * @param userId - Internal user ID (integer)
   * @returns Array of active sessions
   */
  async findUserSessions(userId: number): Promise<ISession[]> {
    return (await this.sessionRepository.find({
      where: { userId, isRevoked: false, expiresAt: MoreThan(new Date()) },
      order: { createdAt: 'DESC' },
    })) as unknown as ISession[];
  }

  /**
   * Update session activity timestamp
   * @param sessionId - Session ID (can be string from JWT or number)
   */
  async updateActivity(sessionId: string | number): Promise<void> {
    const id = typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId;
    await this.sessionRepository.update(id, {
      lastActivityAt: new Date(),
    });
  }

  /**
   * Update session with new tokens (for rotation)
   * @param sessionId - Session ID (can be string from JWT or number)
   */
  async updateTokens(sessionId: string | number, accessTokenHash: string, refreshTokenHash: string): Promise<void> {
    const id = typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId;
    await this.sessionRepository.update(id, {
      accessTokenHash,
      refreshTokenHash,
      lastActivityAt: new Date(),
    });
  }

  /**
   * Create a session and update token hashes atomically within one transaction
   *
   * Uses a callback to generate token hashes after obtaining the session ID.
   * This allows callers to embed sessionId in JWTs, then persist hashes atomically.
   */
  async createSessionAtomic<T>(
    data: {
      userId: number;
      tokenFamily: string;
      deviceId?: string;
      deviceName?: string; // Optional - falls back to parsed value from ClientInfoService
      deviceType?: string; // Optional - falls back to parsed value from ClientInfoService
      // Client info (ipAddress, ipCountry, ipCity, userAgent) automatically extracted from ClientInfoService
      expiresAt: Date;
      isTrustedDevice?: boolean;
      authMethod?: string;
    },
    generateHashes: (sessionId: number) => Promise<{ accessTokenHash: string; refreshTokenHash: string; extra?: T }>,
  ): Promise<{ session: ISession; extra?: T }> {
    // Get client info from context (transparent access)
    // ClientInfoService already parsed the user agent in the interceptor
    const clientInfo = this.clientInfoService.get();

    const result = await this.sessionRepository.manager.transaction(async (trx) => {
      // Use parsed device information from ClientInfoService (already parsed by interceptor)
      // Use provided values or fall back to parsed values from context
      const deviceType = data.deviceType || clientInfo.deviceType || null;
      const deviceName = data.deviceName || clientInfo.deviceName || null;
      const platform = clientInfo.platform || null;
      const browser = clientInfo.browser || null;

      // Generate deviceId if missing
      let deviceId = data.deviceId;
      if (!deviceId) {
        const crypto = await import('crypto');
        deviceId = crypto.randomUUID();
      }

      // Create with placeholder hashes (non-nullable columns)
      const sessionEntity = this.sessionRepository.create({
        userId: data.userId,
        accessTokenHash: '',
        refreshTokenHash: '',
        tokenFamily: data.tokenFamily,
        deviceId,
        deviceName,
        deviceType,
        // Client info automatically extracted from ClientInfoService (transparent access)
        ipAddress: clientInfo.ipAddress || null,
        ipCountry: clientInfo.ipCountry || null,
        ipCity: clientInfo.ipCity || null,
        ipLatitude: clientInfo.ipLatitude || null,
        ipLongitude: clientInfo.ipLongitude || null,
        userAgent: clientInfo.userAgent || null,
        platform,
        browser,
        authMethod: data.authMethod || null,
        expiresAt: data.expiresAt,
        isTrustedDevice: data.isTrustedDevice || false,
        lastActivityAt: new Date(),
      });

      // Debug: Log what we're about to save in atomic transaction
      if (!clientInfo.ipLatitude || !clientInfo.ipLongitude) {
        this.logger?.warn?.(
          `[SessionService.createSessionAtomic] Creating session WITHOUT coordinates: ` +
            `IP=${clientInfo.ipAddress}, country=${clientInfo.ipCountry}, city=${clientInfo.ipCity}, ` +
            `lat=${clientInfo.ipLatitude}, lon=${clientInfo.ipLongitude}`,
        );
      } else {
        this.logger?.debug?.(
          `[SessionService.createSessionAtomic] Creating session WITH coordinates: ` +
            `IP=${clientInfo.ipAddress}, ${clientInfo.ipCity}, ${clientInfo.ipCountry} ` +
            `(${clientInfo.ipLatitude}, ${clientInfo.ipLongitude})`,
        );
      }

      const saved = await trx.save(sessionEntity);
      const savedId = saved.id as number;

      const { accessTokenHash, refreshTokenHash, extra } = await generateHashes(savedId);

      await trx
        .createQueryBuilder()
        .update(this.sessionRepository.target)
        .set({ accessTokenHash, refreshTokenHash, lastActivityAt: new Date() })
        .where({ id: savedId })
        .execute();

      // Re-fetch minimal session fields to return
      const sessionLight = (await trx.findOne(this.sessionRepository.target, {
        where: { id: savedId },
      })) as unknown as ISession | null;

      if (!sessionLight) {
        throw new Error('Failed to load session after creation');
      }

      return { session: sessionLight, extra } as { session: ISession; extra?: T };
    });

    // ============================================================================
    // Audit: Record session creation
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: data.userId,
        eventType: AuthAuditEventType.SESSION_CREATED,
        eventStatus: 'INFO',
        sessionId: result.session.id,
        authMethod: data.authMethod || null,
        // Client info automatically included from context
        metadata: {
          deviceId: result.session.deviceId,
          deviceName: result.session.deviceName,
          deviceType: result.session.deviceType,
          trustedDevice: result.session.isTrustedDevice,
        },
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record SESSION_CREATED audit event: ${errorMessage}`, {
        error: auditError,
        userId: data.userId,
        sessionId: result.session.id,
      });
    }

    return result;
  }

  /**
   * Revoke a single session
   * @param sessionId - Session ID (can be string from JWT or number)
   * @param reason - Optional reason for revocation
   * @param metadata - Optional metadata to include in audit trail
   */
  async revokeSession(sessionId: string | number, reason?: string, metadata?: Record<string, unknown>): Promise<void> {
    const id = typeof sessionId === 'string' ? parseInt(sessionId, 10) : sessionId;

    // Get session to retrieve userId for audit logging
    const session = await this.findById(id);
    if (!session) {
      return; // Session doesn't exist, nothing to revoke
    }

    await this.sessionRepository.update(id, {
      isRevoked: true,
      revokedAt: new Date(),
      revokeReason: reason,
    });

    // ============================================================================
    // Audit: Record session revocation
    // ============================================================================
    try {
      await this.auditService?.recordEvent({
        userId: session.userId,
        eventType: AuthAuditEventType.SESSION_REVOKED,
        eventStatus: 'INFO',
        sessionId: id,
        reason: reason || 'User logout',
        description: `Session revoked: ${reason || 'User logout'}`,
        // Client info automatically included from context
        metadata: metadata || undefined,
      });
    } catch (auditError) {
      // Non-blocking: Log but continue
      const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
      this.logger?.error?.(`Failed to record SESSION_REVOKED audit event: ${errorMessage}`, {
        error: auditError,
        userId: session.userId,
        sessionId: id,
      });
    }
  }

  /**
   * Revoke all sessions for a user (global signout)
   * @param userId - Internal user ID (integer)
   * @param reason - Optional reason for revocation
   * @returns Number of sessions revoked
   */
  async revokeAllUserSessions(userId: number, reason?: string): Promise<number> {
    // Get sessions before revoking for audit logging. Deliberately not findUserSessions:
    // the update below revokes expired rows too, and the audit trail should account for
    // every row it touches.
    const sessions = (await this.sessionRepository.find({
      where: { userId, isRevoked: false },
      order: { createdAt: 'DESC' },
    })) as unknown as ISession[];

    const result = await this.sessionRepository.update(
      { userId, isRevoked: false },
      {
        isRevoked: true,
        revokedAt: new Date(),
        revokeReason: reason,
      },
    );

    const revokedCount = result.affected || 0;

    // ============================================================================
    // Audit: Record session revocations (one event per session for global signout)
    // ============================================================================
    if (revokedCount > 0) {
      try {
        const isGlobalSignout = reason === 'Global signout';

        if (isGlobalSignout) {
          // For global signout, record individual SESSION_REVOKED event for each session
          // AuthService.logoutAll() will record a GLOBAL_SIGNOUT event separately
          for (const session of sessions) {
            try {
              await this.auditService?.recordEvent({
                userId,
                eventType: AuthAuditEventType.SESSION_REVOKED,
                eventStatus: 'INFO',
                reason: 'Global signout',
                description: `Session revoked by global signout`,
                sessionId: session.id,
                // Client info automatically included from context
                metadata: {
                  revokedBy: 'global_signout',
                },
              });
            } catch (sessionAuditError) {
              // Non-blocking: Log but continue with other sessions
              const errorMessage = sessionAuditError instanceof Error ? sessionAuditError.message : 'Unknown error';
              this.logger?.error?.(
                `Failed to record SESSION_REVOKED audit event for session ${session.id}: ${errorMessage}`,
                {
                  error: sessionAuditError,
                  userId,
                  sessionId: session.id,
                },
              );
            }
          }
        } else {
          // For other reasons (e.g., "Login from new session"), record one summary event
          await this.auditService?.recordEvent({
            userId,
            eventType: AuthAuditEventType.SESSION_REVOKED,
            eventStatus: 'INFO',
            reason: reason || 'Session revocation',
            description: `All user sessions revoked (${revokedCount} session(s))`,
            // Client info automatically included from context
            metadata: {
              revokedCount,
              sessionIds: sessions.map((s) => s.id),
            },
          });
        }
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SESSION_REVOKED audit event (all sessions): ${errorMessage}`, {
          error: auditError,
          userId,
          revokedCount,
        });
      }
    }

    return revokedCount;
  }

  /**
   * Revoke all sessions for a user with a specific deviceId
   *
   * Used to prevent duplicate sessions when a user logs in on the same device.
   * Only revokes active (non-revoked, non-expired) sessions to avoid unnecessary updates.
   *
   * @param userId - Internal user ID (integer)
   * @param deviceId - Device identifier to match
   * @param reason - Optional reason for revocation
   * @returns Number of sessions revoked
   *
   * @example
   * ```typescript
   * // Revoke existing sessions before creating new one for same device
   * const revokedCount = await sessionService.revokeUserSessionsByDeviceId(
   *   user.id,
   *   deviceId,
   *   'New login on same device'
   * );
   * ```
   */
  async revokeUserSessionsByDeviceId(userId: number, deviceId: string, reason?: string): Promise<number> {
    const now = new Date();

    // Find active sessions with this deviceId
    const sessions = await this.sessionRepository.find({
      where: {
        userId,
        deviceId,
        isRevoked: false,
        expiresAt: MoreThan(now),
      },
    });

    if (sessions.length === 0) {
      return 0;
    }

    const sessionIds = sessions.map((s) => s.id);

    // Revoke all matching sessions
    const result = await this.sessionRepository.update(
      { id: In(sessionIds) },
      {
        isRevoked: true,
        revokedAt: new Date(),
        revokeReason: reason || 'New login on same device',
      },
    );

    const revokedCount = result.affected || 0;

    // ============================================================================
    // Audit: Record session revocations (summary event for same-device revocation)
    // ============================================================================
    if (revokedCount > 0) {
      try {
        await this.auditService?.recordEvent({
          userId,
          eventType: AuthAuditEventType.SESSION_REVOKED,
          eventStatus: 'INFO',
          reason: reason || 'New login on same device',
          description: `Revoked ${revokedCount} session(s) with deviceId ${deviceId} due to new login on same device`,
          // Client info automatically included from context
          metadata: {
            deviceId,
            revokedCount,
            sessionIds,
          },
        });
      } catch (auditError) {
        // Non-blocking: Log but continue
        const errorMessage = auditError instanceof Error ? auditError.message : 'Unknown error';
        this.logger?.error?.(`Failed to record SESSION_REVOKED audit event for deviceId revocation: ${errorMessage}`, {
          error: auditError,
          userId,
          deviceId,
        });
      }
    }

    return revokedCount;
  }

  /**
   * Revoke all sessions in a token family (for reuse detection)
   */
  async revokeTokenFamily(tokenFamily: string, reason?: string): Promise<number> {
    const result = await this.sessionRepository.update(
      { tokenFamily, isRevoked: false },
      {
        isRevoked: true,
        revokedAt: new Date(),
        revokeReason: reason || 'Token reuse detected',
      },
    );

    return result.affected || 0;
  }

  /**
   * Cleanup expired sessions
   */
  async cleanupExpiredSessions(): Promise<number> {
    const result = await this.sessionRepository.delete({
      expiresAt: LessThan(new Date()),
    });

    return result.affected || 0;
  }

  /**
   * Count active sessions for a user
   * @param userId - Internal user ID (integer)
   * @returns Number of active sessions
   */
  async countUserSessions(userId: number): Promise<number> {
    return await this.sessionRepository.count({
      where: { userId, isRevoked: false, expiresAt: MoreThan(new Date()) },
    });
  }

  // ============================================================================
  // Token Reuse Detection (Security Feature)
  // ============================================================================

  /**
   * Mark a refresh token as used
   *
   * Stores the token hash in cache with expiration matching the refresh token TTL.
   * Used to detect token reuse attacks where stolen tokens are reused multiple times.
   *
   * SECURITY CRITICAL: This prevents token replay attacks
   *
   * @param tokenHash - SHA-256 hash of the refresh token
   * @param ttlSeconds - Time to live in seconds (should match refresh token expiry)
   *
   * @example
   * ```typescript
   * // Mark token as used during refresh
   * await sessionService.markRefreshTokenAsUsed(tokenHash, 30 * 24 * 60 * 60);
   * ```
   */
  async markRefreshTokenAsUsed(tokenHash: string, ttlSeconds: number): Promise<boolean> {
    const key = `used-token:${tokenHash}`;

    // Use atomic set-if-not-exists operation
    // Returns null if key already exists (NX failed), string if key was set
    const result = await this.storageAdapter.set(key, 'true', ttlSeconds, { nx: true });

    return result !== null; // True if successfully set, false if already existed
  }

  /**
   * Check if a refresh token has been used before
   *
   * If token has been used, it indicates a token reuse attack and the entire
   * token family should be revoked immediately.
   *
   * @param tokenHash - SHA-256 hash of the refresh token
   * @returns True if token has been used before, false otherwise
   *
   * @example
   * ```typescript
   * const isReused = await sessionService.isRefreshTokenUsed(tokenHash);
   * if (isReused) {
   *   // TOKEN REUSE DETECTED - SECURITY BREACH!
   *   await sessionService.revokeTokenFamily(session.tokenFamily);
   *   throw new UnauthorizedException('Token reuse detected');
   * }
   * ```
   */
  async isRefreshTokenUsed(tokenHash: string): Promise<boolean> {
    const key = `used-token:${tokenHash}`;
    return await this.storageAdapter.exists(key);
  }

  /**
   * Remember what a refresh token was rotated into, for a short grace period.
   *
   * Rotation makes the old refresh token useless at once, which is the point of it. But two
   * browser tabs can send the same token at the same moment, and a client can lose the response
   * and retry. For those, {@link findRotationResult} returns the tokens the first request was
   * given, so every holder of the old token ends up with the same new one. After the grace
   * period the old token is simply refused.
   *
   * The stored value is encrypted with a key derived from the old refresh token itself, which
   * the server does not keep. Reading the store is therefore not enough to obtain the tokens.
   *
   * @param oldRefreshToken - The refresh token that was just rotated out
   * @param result - Tokens issued in exchange for it
   * @param ttlSeconds - Grace period. Zero or less stores nothing.
   *
   * @example
   * ```typescript
   * await sessionService.rememberRotation(oldRefreshToken, newTokens, 30);
   * ```
   */
  async rememberRotation(oldRefreshToken: string, result: Record<string, unknown>, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) {
      return;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.rotationCipherKey(oldRefreshToken), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(result), 'utf8'), cipher.final()]);
    const sealed = [iv, cipher.getAuthTag(), body].map((part) => part.toString('base64url')).join('.');
    await this.storageAdapter.set(this.rotationKey(oldRefreshToken), sealed, ttlSeconds);
  }

  /**
   * Look up the tokens a refresh token was rotated into moments ago.
   *
   * @param oldRefreshToken - A refresh token that is no longer the session's current one
   * @returns The tokens issued in exchange for it, or null once the grace period has passed
   *
   * @example
   * ```typescript
   * const sameTokens = await sessionService.findRotationResult<TokenResponse>(oldRefreshToken);
   * ```
   */
  async findRotationResult<T>(oldRefreshToken: string): Promise<T | null> {
    const sealed = await this.storageAdapter.get(this.rotationKey(oldRefreshToken));
    if (!sealed) {
      return null;
    }
    try {
      const [iv, tag, body] = sealed.split('.').map((part) => Buffer.from(part, 'base64url'));
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.rotationCipherKey(oldRefreshToken), iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      return JSON.parse(plain) as T;
    } catch {
      // Unreadable entry: treat as absent, so the token is handled as a plain replay
      return null;
    }
  }

  /**
   * Storage key for a rotated refresh token.
   *
   * @param refreshToken - Refresh token that was rotated out
   * @returns Key derived from the token's SHA-256 hash
   */
  private rotationKey(refreshToken: string): string {
    return `refresh-successor:${crypto.createHash('sha256').update(refreshToken).digest('hex')}`;
  }

  /**
   * Encryption key for a rotation entry. Derived from the token itself and unrelated to the
   * storage key, so it cannot be worked out from what is stored.
   *
   * @param refreshToken - Refresh token that was rotated out
   * @returns 32-byte key
   */
  private rotationCipherKey(refreshToken: string): Buffer {
    return crypto.createHmac('sha256', refreshToken).update('nauth:refresh-successor').digest();
  }

  /**
   * Acquire a distributed lock for token refresh
   *
   * Uses atomic set-if-not-exists (NX) operation to prevent concurrent refresh attempts.
   * Lock is automatically released after TTL expires, or manually via releaseRefreshLock.
   *
   * @param lockKey - Lock key (e.g., `session-refresh:${sessionId}` or `refresh-lock:${tokenHash}`)
   * @param ttlMs - Lock TTL in milliseconds (default: 10000ms)
   * @returns True if lock was acquired, false if already locked by another request
   *
   * @example
   * ```typescript
   * const lockKey = `session-refresh:${sessionId}`;
   * const lockAcquired = await sessionService.acquireRefreshLock(lockKey, 10000);
   * if (!lockAcquired) {
   *   throw new Error('Refresh already in progress');
   * }
   * try {
   *   // ... perform refresh ...
   * } finally {
   *   await sessionService.releaseRefreshLock(lockKey);
   * }
   * ```
   */
  async acquireRefreshLock(lockKey: string, ttlMs: number = 10000): Promise<boolean> {
    // ============================================================================
    // CRITICAL FIX: Use atomic set-if-not-exists (NX) for lock acquisition
    // ============================================================================
    // The set() method with nx: true uses a transaction with pessimistic locking
    // to atomically check and insert. This ensures only one request can acquire
    // the lock even when multiple requests arrive simultaneously.
    // Increased default TTL to 10 seconds to handle slower database operations
    // Add small jitter (±5%) to reduce synchronized expirations under load
    const baseTtlSeconds = Math.max(1, Math.ceil(ttlMs / 1000));
    const jitterMax = Math.max(1, Math.floor(baseTtlSeconds * 0.05));
    const jitter = Math.floor(Math.random() * (jitterMax * 2 + 1)) - jitterMax; // [-jitterMax, +jitterMax]
    const ttlWithJitter = Math.max(1, baseTtlSeconds + jitter);

    const result = await this.storageAdapter.set(lockKey, 'locked', ttlWithJitter, { nx: true });

    const acquired = result !== null;

    // Debug logging to help diagnose lock issues
    if (!acquired) {
      // Lock acquisition failed - another request has it
      // This is expected behavior when multiple requests try to refresh simultaneously
    }

    return acquired;
  }

  /**
   * Release a distributed lock for token refresh
   *
   * @param lockKey - Lock key (must match the key used in acquireRefreshLock)
   */
  async releaseRefreshLock(lockKey: string): Promise<void> {
    await this.storageAdapter.del(lockKey);
  }
}
