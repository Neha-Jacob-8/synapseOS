// LEGAL: infrastructure/ may use shared infrastructure and its own inner layers.
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { AlphaEntity } from '../domain/alpha.entity';

export class AlphaRepository {
  constructor(private readonly prisma: PrismaService) {}

  find(id: string): AlphaEntity {
    this.prisma.query(id);
    return new AlphaEntity(id);
  }
}
