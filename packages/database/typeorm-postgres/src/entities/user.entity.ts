import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  Index,
  Generated,
  AfterLoad,
  ValueTransformer,
} from 'typeorm';
import { BaseUser } from '@nauth-toolkit/core';
import { rejoinHashList } from '@nauth-toolkit/core/internal';

/**
 * Reads a list of password hashes back whole.
 *
 * Argon2 hashes contain commas, and `simple-array` joins and splits on commas, so each hash
 * came back from the database in three pieces: backup codes never matched and password history
 * never recognised an earlier password. The pieces are put back together on read. The stored
 * text is left exactly as it was, so no migration is needed and rows written by earlier
 * versions read correctly too.
 */
const hashListTransformer: ValueTransformer = {
  to: (value: string[] | null | undefined): string[] | null | undefined => value,
  from: (value: string[] | null | undefined): string[] | null => {
    if (value === null || value === undefined) {
      return null;
    }
    // Installed next to an older core that does not export the helper, read the list as before
    // rather than fail every user load. Core rebuilds the list itself where it verifies hashes.
    return typeof rejoinHashList === 'function' ? rejoinHashList(value) : value;
  },
};

/**
 * TypeORM PostgreSQL User Entity
 *
 * Extends BaseUser from core and adds PostgreSQL-specific TypeORM decorators.
 * All field definitions and business logic are in the base class.
 *
 * @remarks
 * This approach separates database-specific concerns from business logic,
 * making it easier to add support for other databases (MySQL, MongoDB, Prisma, etc.)
 */
@Entity('nauth_users')
@Index(['sub'], { unique: true })
@Index(['email'])
@Index(['username'])
@Index(['phone'])
@Index(['isActive'])
@Index(['hasSocialAuth'])
export class User extends BaseUser {
  @PrimaryGeneratedColumn()
  declare id: number;

  @Generated('uuid')
  @Column({ type: 'uuid', unique: true })
  declare sub: string;

  @Column({ type: 'varchar', length: 255, nullable: true, unique: true })
  declare username: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  declare firstName: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  declare lastName: string | null;

  @Column({ type: 'varchar', length: 255, unique: true })
  declare email: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  declare phone: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  declare passwordHash: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare passwordChangedAt: Date | null;

  @Column({ type: 'simple-array', nullable: true, transformer: hashListTransformer })
  declare passwordHistory: string[] | null;

  @Column({ type: 'boolean', default: false })
  declare mustChangePassword: boolean;

  @Column({ type: 'boolean', default: false })
  declare isEmailVerified: boolean;

  @Column({ type: 'boolean', default: false })
  declare isPhoneVerified: boolean;

  @Column({ type: 'boolean', default: true })
  declare isActive: boolean;

  @Column({ type: 'boolean', default: false })
  declare isLocked: boolean;

  @Column({ type: 'varchar', length: 100, nullable: true })
  declare lockReason: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare lockedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare lockedUntil: Date | null;

  @Column({ type: 'int', default: 0 })
  declare failedLoginAttempts: number;

  @Column({ type: 'timestamptz', nullable: true })
  declare lastFailedLoginAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare lastLoginAt: Date | null;

  @Column({ type: 'varchar', length: 45, nullable: true })
  declare lastLoginIp: string | null;

  @Column({ type: 'boolean', default: false })
  declare mfaEnabled: boolean;

  @Column({ type: 'simple-array', nullable: true })
  declare mfaMethods: string[] | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare mfaEnforcedAt?: Date | null;

  @Column({ type: 'text', nullable: true })
  declare totpSecret?: string | null;

  @Column({ type: 'simple-array', nullable: true, transformer: hashListTransformer })
  declare backupCodes: string[] | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  declare preferredMfaMethod: string | null;

  @Column({ type: 'boolean', default: false })
  declare mfaExempt?: boolean;

  @Column({ type: 'varchar', length: 500, nullable: true })
  declare mfaExemptReason?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  declare mfaExemptGrantedAt?: Date | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  declare mfaExemptGrantedBy?: string | null;

  @Column({ type: 'boolean', default: false })
  declare hasSocialAuth: boolean;

  @Column({ type: 'simple-array', nullable: true })
  declare socialProviders: string[] | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  declare timezone: string | null;

  @Column({ type: 'varchar', length: 35, nullable: true })
  declare locale: string | null;

  @Column({ type: 'jsonb', nullable: true })
  declare metadata: Record<string, unknown> | null;

  @CreateDateColumn({ type: 'timestamptz' })
  declare createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  declare updatedAt: Date;

  @DeleteDateColumn({ type: 'timestamptz' })
  declare deletedAt: Date | null;

  /**
   * Whether this user has a password set
   * Computed field - derived from passwordHash at runtime via @AfterLoad hook
   */
  declare hasPasswordHash?: boolean;

  /**
   * Compute hasPasswordHash from passwordHash
   *
   * This hook runs after the entity is loaded from the database.
   * It computes the boolean flag. Note: passwordHash is NOT deleted here
   * to allow AuthService.getUserForAuthContext() to check it before deletion.
   * The service method handles passwordHash deletion after computing hasPasswordHash.
   */
  @AfterLoad()
  computeHasPasswordHash(): void {
    // Compute hasPasswordHash from passwordHash
    // NOTE: Do NOT delete passwordHash here - it's needed by AuthService.getUserForAuthContext()
    // The service method will delete it after computing hasPasswordHash
    this.hasPasswordHash = Boolean(this.passwordHash);
  }
}
