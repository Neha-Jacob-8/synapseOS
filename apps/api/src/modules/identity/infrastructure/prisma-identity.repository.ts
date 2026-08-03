import { Injectable } from '@nestjs/common';
import { Prisma, type Identity as IdentityRow, type PasswordCredential as CredentialRow } from '@prisma/client';
import { ConflictError, SubjectDirectory, UserId, type Role } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import type { Email } from '../domain/email';
import { Identity } from '../domain/identity.entity';
import { PasswordCredential } from '../domain/password-credential.entity';
import {
  IdentityRepository,
  PasswordCredentialRepository,
} from '../application/ports/identity.repository';

/** Postgres unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

const toIdentity = (row: IdentityRow): Identity =>
  Identity.fromSnapshot({
    id: UserId(row.id),
    email: row.email,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
    createdById: row.createdById === null ? null : UserId(row.createdById),
    deactivatedAt: row.deactivatedAt,
    createdAt: row.createdAt,
  });

const toCredential = (row: CredentialRow): PasswordCredential =>
  PasswordCredential.fromSnapshot({
    identityId: UserId(row.identityId),
    hash: row.hash,
    mustChangePassword: row.mustChangePassword,
    temporaryExpiresAt: row.temporaryExpiresAt,
    passwordChangedAt: row.passwordChangedAt,
  });

/**
 * The only file in the identity module that knows this is Postgres.
 *
 * Mapping is explicit in both directions rather than spreading rows into
 * entities. It is more typing, and it is what makes adding a database column
 * an additive change instead of one that silently appears on the domain
 * object.
 */
@Injectable()
export class PrismaIdentityRepository extends IdentityRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async findById(id: UserId): Promise<Identity | null> {
    const row = await this.prisma.identity.findUnique({ where: { id } });
    return row === null ? null : toIdentity(row);
  }

  async findByEmail(email: Email): Promise<Identity | null> {
    // `email.value` is already normalised to lowercase by the Email value
    // object, so this stays an index lookup rather than a lower() scan.
    const row = await this.prisma.identity.findUnique({ where: { email: email.value } });
    return row === null ? null : toIdentity(row);
  }

  async listByRoles(roles: readonly Role[]): Promise<readonly Identity[]> {
    const rows = await this.prisma.identity.findMany({
      where: { role: { in: [...roles] } },
      orderBy: [{ status: 'asc' }, { displayName: 'asc' }],
    });
    return rows.map(toIdentity);
  }

  async createWithCredential(identity: Identity, credential: PasswordCredential): Promise<void> {
    try {
      await this.prisma.$transaction([
        this.prisma.identity.create({
          data: {
            id: identity.id,
            email: identity.email.value,
            displayName: identity.displayName,
            role: identity.role,
            status: identity.status,
            createdById: identity.createdById,
            createdAt: identity.createdAt,
          },
        }),
        this.prisma.passwordCredential.create({
          data: {
            identityId: credential.identityId,
            hash: credential.hash,
            mustChangePassword: credential.mustChangePassword,
            temporaryExpiresAt: credential.temporaryExpiresAt,
            passwordChangedAt: credential.passwordChangedAt,
          },
        }),
      ]);
    } catch (error) {
      /**
       * The use case checks for a duplicate email first, for a good error
       * message. Two concurrent requests can both pass that check, so the
       * unique index is the real guarantee — and it has to surface as the same
       * domain error, not a 500.
       */
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === UNIQUE_VIOLATION) {
        throw new ConflictError('An account with that email already exists', 'identity.email_taken');
      }
      throw error;
    }
  }

  async save(identity: Identity): Promise<void> {
    await this.prisma.identity.update({
      where: { id: identity.id },
      data: {
        displayName: identity.displayName,
        status: identity.status,
        deactivatedAt: identity.deactivatedAt,
      },
    });
  }
}

@Injectable()
export class PrismaPasswordCredentialRepository extends PasswordCredentialRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async findByIdentityId(identityId: UserId): Promise<PasswordCredential | null> {
    const row = await this.prisma.passwordCredential.findUnique({ where: { identityId } });
    return row === null ? null : toCredential(row);
  }

  async save(credential: PasswordCredential): Promise<void> {
    const data = {
      hash: credential.hash,
      mustChangePassword: credential.mustChangePassword,
      temporaryExpiresAt: credential.temporaryExpiresAt,
      passwordChangedAt: credential.passwordChangedAt,
    };

    // Upsert rather than update: a credential reset creates a fresh entity for
    // an identity that already has one, and both paths land here.
    await this.prisma.passwordCredential.upsert({
      where: { identityId: credential.identityId },
      create: { identityId: credential.identityId, ...data },
      update: data,
    });
  }
}

/**
 * Backs `WorkspaceScope.authorize` (§3.1).
 *
 * Deliberately narrow: it answers "what is this person's role, if they are
 * active" and nothing else. A richer interface here would tempt the
 * authorization path into loading whole identities and making decisions from
 * fields that are not part of the access model.
 */
@Injectable()
export class PrismaSubjectDirectory extends SubjectDirectory {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async activeRoleOf(userId: UserId): Promise<Role | null> {
    const row = await this.prisma.identity.findFirst({
      where: { id: userId, status: 'ACTIVE' },
      select: { role: true },
    });
    return row?.role ?? null;
  }
}
