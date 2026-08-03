// VIOLATION: domain/ reaching into shared INFRASTRUCTURE.
// This is the exact coupling the split between `shared-kernel` and
// `shared-infrastructure` exists to prevent — an entity that knows about Prisma.
import { PrismaService } from '../../../shared/persistence/prisma.service';

export class LeakyEntity {
  constructor(private readonly prisma: PrismaService) {}
}
