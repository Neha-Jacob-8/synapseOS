import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ProcessDocumentStageUseCase } from '../../src/modules/documents/application/use-cases/document.use-cases';
import { DocumentId, UserId } from '../../src/shared/kernel';
import { TestHarness } from './harness';

/**
 * Documents through the full stack: real Postgres, real S3 storage (RustFS), real guards.
 *
 * The upload itself is a direct PUT to the presigned URL — exactly what a
 * browser does — so this exercises the storage round trip rather than mocking
 * the part most likely to be misconfigured.
 */

const ADMIN_EMAIL = 'docs-admin@synapseos.test';
const ADMIN_PASSWORD = 'docs-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';

interface Session {
  accessToken: string;
  userId: string;
}

describe('Phase 4 — Documents', () => {
  let harness: TestHarness;
  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;

  beforeAll(async () => {
    harness = await TestHarness.start();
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

  /** Reserve → PUT the bytes → confirm. The whole browser-side flow. */
  const uploadDocument = async (
    session: Session,
    filename: string,
    content: Buffer,
    mimeType = 'text/plain',
  ): Promise<string> => {
    const ticket = await harness.http
      .post(`${API}/documents/upload-url`)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ filename, mimeType, sizeBytes: content.length });

    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);

    // Straight to storage, no Authorization header — the signature is the auth.
    const put = await fetch(ticket.body.uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(content),
      headers: { 'Content-Type': mimeType, 'Content-Length': String(content.length) },
    });
    expect(put.ok, `upload failed: ${put.status}`).toBe(true);

    return ticket.body.documentId as string;
  };

  beforeEach(async () => {
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Docs Admin',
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
    hr = await onboard(admin, { email: 'docs-hr@synapseos.test', displayName: 'Hema Rao', role: 'HR' });
    employee = await onboard(hr, {
      email: 'docs-employee@synapseos.test',
      displayName: 'Priya Raman',
      role: 'EMPLOYEE',
    });
    colleague = await onboard(hr, {
      email: 'docs-colleague@synapseos.test',
      displayName: 'Sam Okafor',
      role: 'EMPLOYEE',
    });
  });

  describe('the two-step upload', () => {
    it('reserves, uploads directly to storage, and confirms', async () => {
      const content = Buffer.from('# Handover\n\nThe migration runbook lives here.', 'utf8');
      const documentId = await uploadDocument(employee, 'handover.md', content, 'text/markdown');

      const confirmed = await harness.http
        .post(`${API}/documents/${documentId}/confirm`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
      // Confirmation moves it into the pipeline; the worker takes it from here.
      expect(confirmed.body.status).toBe('EXTRACTING');
      expect(confirmed.body.isProcessing).toBe(true);
      expect(confirmed.body.ownerId).toBe(employee.userId);
    });

    it('emits DocumentIngested into the outbox, in the same transaction', async () => {
      const documentId = await uploadDocument(employee, 'notes.txt', Buffer.from('hello there'));
      await harness.http
        .post(`${API}/documents/${documentId}/confirm`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      const events = await harness.prisma.outboxEvent.findMany({
        where: { aggregateId: documentId },
      });
      expect(events.map((event) => event.eventName)).toEqual(['documents.ingested']);
      expect(events[0]?.aggregateType).toBe('Document');
    });

    it('refuses to confirm when no file was uploaded', async () => {
      const ticket = await harness.http
        .post(`${API}/documents/upload-url`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ filename: 'ghost.txt', mimeType: 'text/plain', sizeBytes: 10 });

      // Reserved but never PUT — a client that crashed mid-upload, or lied.
      const confirmed = await harness.http
        .post(`${API}/documents/${ticket.body.documentId}/confirm`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      expect(confirmed.status).toBe(409);
      expect(confirmed.body.code).toBe('documents.upload_missing');
    });

    it('refuses to confirm twice', async () => {
      const documentId = await uploadDocument(employee, 'once.txt', Buffer.from('content here'));
      const auth = { Authorization: `Bearer ${employee.accessToken}` };

      await harness.http.post(`${API}/documents/${documentId}/confirm`).set(auth).expect(200);
      const again = await harness.http.post(`${API}/documents/${documentId}/confirm`).set(auth);

      // Otherwise a double-click queues two extractions of the same file.
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('documents.already_uploaded');
    });

    it('rejects an oversized file before any URL is issued', async () => {
      const response = await harness.http
        .post(`${API}/documents/upload-url`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ filename: 'huge.pdf', mimeType: 'application/pdf', sizeBytes: 200 * 1024 * 1024 });

      expect(response.status).toBe(400);
    });

    it('rejects an unsupported type', async () => {
      const response = await harness.http
        .post(`${API}/documents/upload-url`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ filename: 'archive.zip', mimeType: 'application/zip', sizeBytes: 1024 });

      expect(response.status).toBe(400);
    });
  });

  describe('cross-workspace isolation', () => {
    let documentId: string;

    beforeEach(async () => {
      documentId = await uploadDocument(employee, 'private.txt', Buffer.from('confidential notes'));
      await harness.http
        .post(`${API}/documents/${documentId}/confirm`)
        .set('Authorization', `Bearer ${employee.accessToken}`);
    });

    it("hides a colleague's document from every path", async () => {
      const auth = { Authorization: `Bearer ${colleague.accessToken}` };

      expect((await harness.http.get(`${API}/documents/${documentId}`).set(auth)).status).toBe(404);
      expect(
        (await harness.http.get(`${API}/documents/${documentId}/download-url`).set(auth)).status,
      ).toBe(404);
      expect((await harness.http.delete(`${API}/documents/${documentId}`).set(auth)).status).toBe(404);

      // Critically, no download URL was minted — once issued it is a bearer
      // credential for the object and no later check can take it back.
      expect(await harness.prisma.document.count({ where: { id: documentId } })).toBe(1);
    });

    it('keeps listings scoped', async () => {
      const theirs = await harness.http
        .get(`${API}/documents`)
        .set('Authorization', `Bearer ${colleague.accessToken}`);

      expect(theirs.body.items).toEqual([]);
      expect(theirs.body.total).toBe(0);
    });

    it('refuses an ADMIN reading an employee workspace', async () => {
      const response = await harness.http
        .get(`${API}/documents?subjectUserId=${employee.userId}`)
        .set('Authorization', `Bearer ${admin.accessToken}`);

      expect(response.status).toBe(404);
    });

    it('lets HR read with elevated access, and audits it', async () => {
      await harness.prisma.auditEntry.deleteMany();

      const response = await harness.http
        .get(`${API}/documents?subjectUserId=${employee.userId}&justification=Handover%20review`)
        .set('Authorization', `Bearer ${hr.accessToken}`);

      expect(response.status).toBe(200);
      expect(response.body.items).toHaveLength(1);

      const entries = await harness.prisma.auditEntry.findMany({
        where: { action: 'WORKSPACE_ELEVATED_ACCESS' },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.justification).toBe('Handover review');
    });
  });

  describe('download and delete', () => {
    it('issues a working, short-lived download URL', async () => {
      const content = Buffer.from('the actual file contents');
      const documentId = await uploadDocument(employee, 'readme.txt', content);

      const link = await harness.http
        .get(`${API}/documents/${documentId}/download-url`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      expect(link.status).toBe(200);
      const fetched = await fetch(link.body.url);
      expect(fetched.ok).toBe(true);
      expect(Buffer.from(await fetched.arrayBuffer()).toString()).toBe(content.toString());
      // Forced download, so uploaded HTML cannot execute on the storage origin.
      expect(fetched.headers.get('content-disposition')).toContain('attachment');
    });

    it('removes the row and the stored object', async () => {
      const documentId = await uploadDocument(employee, 'temp.txt', Buffer.from('delete me soon'));
      const auth = { Authorization: `Bearer ${employee.accessToken}` };

      const link = await harness.http.get(`${API}/documents/${documentId}/download-url`).set(auth);
      await harness.http.delete(`${API}/documents/${documentId}`).set(auth).expect(204);

      expect(await harness.prisma.document.count({ where: { id: documentId } })).toBe(0);
      // The previously valid URL now resolves to nothing.
      expect((await fetch(link.body.url)).ok).toBe(false);
    });
  });

  it('a retry of a failed document queues a fresh job that the worker actually runs', async () => {
    // Whitespace only: extraction fails permanently, with no API involved.
    const documentId = await uploadDocument(employee, 'blank.txt', Buffer.from('   \n\n   '));
    const auth = { Authorization: `Bearer ${employee.accessToken}` };
    await harness.http.post(`${API}/documents/${documentId}/confirm`).set(auth).expect(200);

    const extract = () =>
      harness.app.get(ProcessDocumentStageUseCase).execute({
        documentId: DocumentId(documentId),
        ownerId: UserId(employee.userId),
        stage: 'EXTRACT',
        finalAttempt: false,
      });

    expect(await extract()).toBe('failed');
    const failed = await harness.http.get(`${API}/documents/${documentId}`).set(auth);
    expect(failed.body).toMatchObject({ status: 'FAILED_EXTRACTION', failureReason: 'This file is empty' });

    const retried = await harness.http.post(`${API}/documents/${documentId}/retry`).set(auth);
    expect(retried.status).toBe(200);
    expect(retried.body.status).toBe('EXTRACTING');

    // The bug this guards: retry used to change the status and record no
    // event, so nothing was queued and the document sat in EXTRACTING forever.
    const events = await harness.prisma.outboxEvent.findMany({
      where: { aggregateId: documentId },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((event) => event.eventName)).toEqual([
      'documents.ingested',
      'documents.failed',
      'documents.retry_requested',
    ]);
    expect(events[2]?.payload).toMatchObject({ stage: 'EXTRACT', ownerId: employee.userId });

    // And the stage runs again rather than skipping.
    expect(await extract()).toBe('failed');
  });

  it('refuses to retry a document that has not failed', async () => {
    const documentId = await uploadDocument(employee, 'fine.txt', Buffer.from('nothing wrong here'));

    const response = await harness.http
      .post(`${API}/documents/${documentId}/retry`)
      .set('Authorization', `Bearer ${employee.accessToken}`);

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('documents.not_retryable');
  });

  it('requires authentication', async () => {
    expect((await harness.http.get(`${API}/documents`)).status).toBe(401);
  });
});
