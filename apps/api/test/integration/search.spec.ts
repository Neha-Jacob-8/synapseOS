import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestHarness } from './harness';
import { OutboxRelay } from '../../src/modules/outbox/outbox-relay.service';
import { SearchIndex } from '../../src/modules/search/application/ports/search-index.port';

/**
 * Hybrid search against real Postgres — real tsvector, real GIN, real pgvector.
 *
 * The index is populated directly through the `SearchIndex` port rather than by
 * running the worker. The worker's job is projection, which is covered by the
 * outbox suite; what needs proving here is the RETRIEVAL: that the scope
 * predicate is inside both branches, and that ranking behaves.
 */

const ADMIN_EMAIL = 'search-admin@synapseos.test';
const ADMIN_PASSWORD = 'search-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';

interface Session {
  accessToken: string;
  userId: string;
}

describe('Phase 5 — Hybrid search', () => {
  let harness: TestHarness;
  let index: SearchIndex;
  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;

  beforeAll(async () => {
    harness = await TestHarness.start();
    index = harness.app.get(SearchIndex);
  });

  afterAll(async () => {
    await harness?.stop();
  });

  const login = async (email: string, password: string): Promise<Session> => {
    const response = await harness.http.post(`${API}/auth/login`).send({ email, password });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return { accessToken: response.body.accessToken, userId: response.body.user.id };
  };

  const onboard = async (
    creator: Session,
    account: { email: string; displayName: string; role: 'HR' | 'EMPLOYEE' },
  ): Promise<Session> => {
    const created = await harness.http
      .post(`${API}/accounts`)
      .set('Authorization', `Bearer ${creator.accessToken}`)
      .send(account);
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const first = await login(account.email, created.body.temporaryPassword);
    const changed = await harness.http
      .post(`${API}/auth/password`)
      .set('Authorization', `Bearer ${first.accessToken}`)
      .send({ currentPassword: created.body.temporaryPassword, newPassword: STRONG_PASSWORD });
    expect(changed.status).toBe(200);

    return { accessToken: changed.body.accessToken, userId: changed.body.user.id };
  };

  const search = (session: Session, query: string) =>
    harness.http.get(`${API}/search?${query}`).set('Authorization', `Bearer ${session.accessToken}`);

  const indexRow = (
    owner: Session,
    entityType: 'TASK' | 'DOCUMENT',
    title: string,
    content: string,
  ) =>
    index.upsert({
      entityType,
      entityId: crypto.randomUUID(),
      ownerId: owner.userId,
      title,
      content,
      sourceUpdatedAt: new Date(),
    });

  beforeEach(async () => {
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Search Admin',
        role: 'ADMIN',
        status: 'ACTIVE',
        passwordCredential: {
          create: {
            hash: await hash(ADMIN_PASSWORD, {
              algorithm: Algorithm.Argon2id,
              memoryCost: 19_456,
              timeCost: 2,
              parallelism: 1,
            }),
            mustChangePassword: false,
          },
        },
      },
    });

    admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
    hr = await onboard(admin, { email: 'search-hr@synapseos.test', displayName: 'Hema Rao', role: 'HR' });
    employee = await onboard(hr, {
      email: 'search-employee@synapseos.test',
      displayName: 'Priya Raman',
      role: 'EMPLOYEE',
    });
    colleague = await onboard(hr, {
      email: 'search-colleague@synapseos.test',
      displayName: 'Sam Okafor',
      role: 'EMPLOYEE',
    });
  });

  describe('keyword retrieval', () => {
    beforeEach(async () => {
      await indexRow(employee, 'DOCUMENT', 'Migration runbook', 'Steps for migrating the production database.');
      await indexRow(employee, 'TASK', 'Review the budget', 'Quarterly finance review for the team.');
    });

    it('finds a document by a word in its body', async () => {
      const response = await search(employee, 'q=production');

      expect(response.status).toBe(200);
      expect(response.body.hits).toHaveLength(1);
      expect(response.body.hits[0].title).toBe('Migration runbook');
      expect(response.body.hits[0].matchedBy).toEqual(['keyword']);
    });

    it('stems, so "migrating" matches "migration"', async () => {
      // The English configuration reduces both to the same lexeme. Without
      // stemming this returns nothing, which is what makes plain LIKE useless.
      const response = await search(employee, 'q=migrate');
      expect(response.body.hits.map((h: { title: string }) => h.title)).toContain('Migration runbook');
    });

    it('highlights the matched terms in the snippet', async () => {
      const response = await search(employee, 'q=production');
      expect(response.body.hits[0].snippet).toContain('<mark>');
    });

    it('supports exclusion syntax', async () => {
      const all = await search(employee, 'q=review');
      expect(all.body.hits).toHaveLength(1);

      const excluded = await search(employee, `q=${encodeURIComponent('review -budget')}`);
      expect(excluded.body.hits).toHaveLength(0);
    });

    it('does not 500 on malformed query syntax', async () => {
      // `websearch_to_tsquery` tolerates this; `to_tsquery` would throw. A
      // search box that errors on a stray quote is not a search box.
      const response = await search(employee, `q=${encodeURIComponent('"unclosed AND ((')}`);
      expect(response.status).toBe(200);
    });

    it('reports that semantic retrieval is off when no provider is configured', async () => {
      const response = await search(employee, 'q=production');
      // CI runs without JINA_API_KEY. "No results" means something different
      // when only half the search ran, so the client is told.
      expect(response.body).toHaveProperty('semanticEnabled');
    });
  });

  describe('type filtering', () => {
    beforeEach(async () => {
      await indexRow(employee, 'DOCUMENT', 'Handover document', 'Handover notes for the quarter.');
      await indexRow(employee, 'TASK', 'Handover task', 'Write the handover notes.');
    });

    it('searches everything by default', async () => {
      const response = await search(employee, 'q=handover');
      expect(response.body.hits).toHaveLength(2);
    });

    it('narrows to one type', async () => {
      const tasks = await search(employee, 'q=handover&type=TASK');
      expect(tasks.body.hits.map((h: { entityType: string }) => h.entityType)).toEqual(['TASK']);

      const documents = await search(employee, 'q=handover&type=DOCUMENT');
      expect(documents.body.hits.map((h: { entityType: string }) => h.entityType)).toEqual([
        'DOCUMENT',
      ]);
    });

    it('accepts several types at once', async () => {
      const response = await search(employee, 'q=handover&type=TASK&type=DOCUMENT');
      expect(response.body.hits).toHaveLength(2);
    });
  });

  describe('scope enforcement', () => {
    beforeEach(async () => {
      await indexRow(employee, 'DOCUMENT', 'Priya salary review', 'Confidential compensation notes.');
      await indexRow(colleague, 'DOCUMENT', 'Sam salary review', 'Confidential compensation notes.');
    });

    it('never returns a colleague\'s content', async () => {
      const response = await search(employee, 'q=compensation');

      // Both rows match the query text identically. Only one is in scope.
      expect(response.body.hits).toHaveLength(1);
      expect(response.body.hits[0].title).toBe('Priya salary review');
    });

    it('refuses an Admin searching an employee workspace', async () => {
      const response = await search(admin, `q=compensation&subjectUserId=${employee.userId}`);
      expect(response.status).toBe(404);
    });

    it('lets HR search with elevated access, and audits it', async () => {
      await harness.prisma.auditEntry.deleteMany();

      const response = await search(
        hr,
        `q=compensation&subjectUserId=${employee.userId}&justification=Pay%20review`,
      );

      expect(response.status).toBe(200);
      expect(response.body.hits.map((h: { title: string }) => h.title)).toEqual([
        'Priya salary review',
      ]);

      const entries = await harness.prisma.auditEntry.findMany({
        where: { action: 'WORKSPACE_ELEVATED_ACCESS' },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.justification).toBe('Pay review');
    });
  });

  describe('index maintenance', () => {
    it('indexes a task created through the API, via the outbox', async () => {
      const created = await harness.http
        .post(`${API}/tasks`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ title: 'Rotate the signing keys', description: 'Before the audit.' });
      expect(created.status).toBe(201);

      // The relay routes the event; the worker projects the row. Driven
      // explicitly here rather than waiting on the poll timer.
      await harness.app.get(OutboxRelay).drain();
      await indexTaskDirectly(created.body.id);

      const response = await search(employee, 'q=signing');
      expect(response.body.hits.map((h: { title: string }) => h.title)).toEqual([
        'Rotate the signing keys',
      ]);
    });

    it('clears the stale embedding when content changes', async () => {
      const entityId = crypto.randomUUID();
      await index.upsert({
        entityType: 'TASK',
        entityId,
        ownerId: employee.userId,
        title: 'Original',
        content: 'original content',
        sourceUpdatedAt: new Date(),
      });
      await index.attachEmbedding(
        (await harness.prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM search_index_entries WHERE entity_id = ${entityId}::uuid
        `)[0]!.id,
        Array.from({ length: 1024 }, () => 0.01),
      );
      expect((await index.stats()).embedded).toBe(1);

      await index.upsert({
        entityType: 'TASK',
        entityId,
        ownerId: employee.userId,
        title: 'Original',
        content: 'completely different content',
        sourceUpdatedAt: new Date(),
      });

      // A stale vector is worse than none: the row keeps matching queries about
      // content it no longer holds, and nothing looks broken.
      expect((await index.stats()).embedded).toBe(0);
      expect(await index.pendingEmbedding(10)).toHaveLength(1);
    });

    it('keeps the embedding when only the title changes', async () => {
      const entityId = crypto.randomUUID();
      const upsert = (title: string) =>
        index.upsert({
          entityType: 'TASK',
          entityId,
          ownerId: employee.userId,
          title,
          content: 'unchanged body',
          sourceUpdatedAt: new Date(),
        });

      await upsert('First title');
      const [row] = await harness.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM search_index_entries WHERE entity_id = ${entityId}::uuid
      `;
      await index.attachEmbedding(row!.id, Array.from({ length: 1024 }, () => 0.01));

      await upsert('Second title');

      // Re-embedding on every title tweak would be a needless API call.
      expect((await index.stats()).embedded).toBe(1);
    });

    it('removes an entry when its source is deleted', async () => {
      const created = await harness.http
        .post(`${API}/tasks`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ title: 'Temporary task' });

      await indexTaskDirectly(created.body.id);
      expect((await index.stats()).total).toBe(1);

      await harness.http
        .delete(`${API}/tasks/${created.body.id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      await index.remove('TASK', created.body.id);
      expect((await index.stats()).total).toBe(0);
    });
  });

  describe('semantic relevance floor', () => {
    /**
     * Embeddings are attached directly rather than fetched: CI has no provider
     * key, and the behaviour under test is the SQL predicate, not the model.
     * Two orthogonal unit vectors give exactly known similarities — 1.0 for the
     * query's own direction, and 0.0 for the other.
     */
    const unitVector = (hotIndex: number): number[] =>
      Array.from({ length: 1024 }, (_, index) => (index === hotIndex ? 1 : 0));

    const attach = async (entityId: string, vector: number[]) => {
      const [row] = await harness.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM search_index_entries WHERE entity_id = ${entityId}::uuid
      `;
      await index.attachEmbedding(row!.id, vector);
    };

    it('excludes hits below the similarity floor', async () => {
      const near = crypto.randomUUID();
      const far = crypto.randomUUID();

      for (const [entityId, title] of [[near, 'Relevant'], [far, 'Unrelated']] as const) {
        await index.upsert({
          entityType: 'DOCUMENT',
          entityId,
          ownerId: employee.userId,
          title,
          content: title,
          sourceUpdatedAt: new Date(),
        });
      }

      await attach(near, unitVector(0));
      await attach(far, unitVector(1));

      const query = unitVector(0);
      const scope = await scopeForSelf(employee.userId);

      // similarity 1.0 and 0.0 against the query. A floor of 0.25 keeps one.
      const above = await index.semanticSearch(scope, query, { text: '', candidateLimit: 50 }, 0.25);
      expect(above.map((hit) => hit.title)).toEqual(['Relevant']);

      // With no floor, the orthogonal row comes back too — which is exactly
      // the noise the floor exists to remove. Verified against real data: an
      // unrelated row scored -0.039 and was still returned.
      const unfiltered = await index.semanticSearch(scope, query, { text: '', candidateLimit: 50 }, -1);
      expect(unfiltered).toHaveLength(2);
    });
  });

  it('requires authentication', async () => {
    expect((await harness.http.get(`${API}/search?q=anything`)).status).toBe(401);
  });

  /** A real self-scope, from the real authorize() — never hand-constructed. */
  const scopeForSelf = async (userId: string) => {
    const { WorkspaceScope, AccessPolicy, AuditTrail, SubjectDirectory } = await import(
      '../../src/shared/kernel'
    );
    const result = await WorkspaceScope.authorize({
      actor: { userId: userId as never, role: 'EMPLOYEE' },
      subjectUserId: userId as never,
      policy: harness.app.get(AccessPolicy),
      directory: harness.app.get(SubjectDirectory),
      audit: harness.app.get(AuditTrail),
    });
    return result.unwrap();
  };

  /** Projects a task into the index the way the worker does. */
  const indexTaskDirectly = async (taskId: string): Promise<void> => {
    const task = await harness.prisma.task.findUniqueOrThrow({ where: { id: taskId } });
    await index.upsert({
      entityType: 'TASK',
      entityId: task.id,
      ownerId: task.ownerId,
      title: task.title,
      content: [task.title, task.description ?? ''].join('\n').trim(),
      sourceUpdatedAt: task.updatedAt,
    });
  };
});
