import { PrismaClient } from '@prisma/client';
import { Algorithm, hash } from '@node-rs/argon2';

/**
 * Bootstrap the first Admin.
 *
 * This exists because account creation requires an authenticated Admin, so the
 * first one cannot come from the API — that would mean an unauthenticated
 * endpoint capable of minting administrative authority, which is a back door
 * whether or not it is guarded by a "is the table empty" check that races.
 *
 * Idempotent and refuses to run against a populated table: seeding is a
 * one-time bootstrap, not a fixture loader.
 */

const PARAMS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

const prisma = new PrismaClient();

const main = async (): Promise<void> => {
  const email = process.env['BOOTSTRAP_ADMIN_EMAIL']?.trim().toLowerCase();
  const password = process.env['BOOTSTRAP_ADMIN_PASSWORD'];

  if (email === undefined || email === '' || password === undefined || password === '') {
    console.log('BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD not set — nothing to seed.');
    return;
  }

  const existing = await prisma.identity.count({ where: { role: 'ADMIN' } });
  if (existing > 0) {
    console.log(`An Admin already exists (${existing}). Seed skipped.`);
    return;
  }

  const identity = await prisma.identity.create({
    data: {
      email,
      displayName: 'Administrator',
      role: 'ADMIN',
      // ACTIVE, not PENDING: the operator chose this password themselves, so
      // there is no temporary credential to rotate.
      status: 'ACTIVE',
      passwordCredential: {
        create: {
          hash: await hash(password, PARAMS),
          mustChangePassword: false,
          temporaryExpiresAt: null,
        },
      },
    },
  });

  console.log(`Seeded Admin ${identity.email} (${identity.id}).`);
  console.log('Change this password before exposing the API to anyone.');
};

main()
  .catch((error: unknown) => {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
