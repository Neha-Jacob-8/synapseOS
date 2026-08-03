import { Injectable } from '@nestjs/common';
import type { Session as SessionRow } from '@prisma/client';
import { UserId } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { Session } from '../domain/session.entity';
import { SessionRepository } from '../application/ports/session.repository';

const toSession = (row: SessionRow): Session =>
  Session.fromSnapshot({
    id: row.id,
    identityId: UserId(row.identityId),
    refreshTokenHash: row.refreshTokenHash,
    familyId: row.familyId,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    rotatedAt: row.rotatedAt,
    revokedAt: row.revokedAt,
  });

@Injectable()
export class PrismaSessionRepository extends SessionRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async findByRefreshTokenHash(hash: string): Promise<Session | null> {
    const row = await this.prisma.session.findUnique({ where: { refreshTokenHash: hash } });
    return row === null ? null : toSession(row);
  }

  async create(session: Session): Promise<void> {
    await this.prisma.session.create({
      data: {
        id: session.id,
        identityId: session.identityId,
        refreshTokenHash: session.refreshTokenHash,
        familyId: session.familyId,
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
      },
    });
  }

  /**
   * One transaction, and the `rotatedAt: null` guard is the important part.
   *
   * Two refreshes arriving together would otherwise both read an unrotated
   * session and both issue a successor, leaving two live tokens in the family
   * and no way to tell which one leaked. The conditional update means exactly
   * one of them matches a row; the loser updates zero rows, the transaction
   * throws, and its refresh fails — which is the correct outcome for a
   * duplicate.
   */
  async rotate(retired: Session, successor: Session): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.session.updateMany({
        where: { id: retired.id, rotatedAt: null, revokedAt: null },
        data: { rotatedAt: retired.rotatedAt },
      });

      if (updated.count !== 1) {
        throw new Error(`Session ${retired.id} was already rotated or revoked`);
      }

      await tx.session.create({
        data: {
          id: successor.id,
          identityId: successor.identityId,
          refreshTokenHash: successor.refreshTokenHash,
          familyId: successor.familyId,
          issuedAt: successor.issuedAt,
          expiresAt: successor.expiresAt,
        },
      });
    });
  }

  async revokeFamily(familyId: string, now: Date): Promise<void> {
    // `revokedAt: null` keeps the ORIGINAL revocation time on rows that were
    // already revoked — an audit trail that gets restamped on every retry is
    // not much of a trail.
    await this.prisma.session.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  async revokeAllForIdentity(identityId: UserId, now: Date): Promise<void> {
    await this.prisma.session.updateMany({
      where: { identityId, revokedAt: null },
      data: { revokedAt: now },
    });
  }

  async revoke(session: Session): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { revokedAt: session.revokedAt },
    });
  }
}
