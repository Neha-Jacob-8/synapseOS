// Stands in for PrismaService: shared INFRASTRUCTURE, not kernel. domain/ must
// never be allowed to reach this.
import { identity } from '../kernel';

export class PrismaService {
  query(sql: string): string {
    return identity(sql);
  }
}
