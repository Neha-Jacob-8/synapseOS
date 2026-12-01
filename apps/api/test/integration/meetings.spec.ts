import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AudioStorage, MeetingId, UserId } from '../../src/shared/kernel';
import {
  Transcriber,
  TranscriptionFailed,
  type TranscriptionResult,
} from '../../src/modules/meetings/application/ports/meeting.ports';
import { ProcessMeetingStageUseCase } from '../../src/modules/meetings/application/use-cases/meeting.use-cases';
import { SearchIndexingWorker } from '../../src/modules/search/infrastructure/search-indexing.worker';
import { TestHarness } from './harness';

/**
 * Meetings through the full stack: real Postgres, real S3 storage (RustFS) (the audio
 * bucket), real guards, real outbox and search projection.
 *
 * Only the Transcriber is a double — the real one sends audio to a paid API.
 * The adapter's own pieces (ffmpeg chunking, response merging) are unit-tested
 * against the real ffmpeg in audio-pipeline.spec.ts.
 */

const ADMIN_EMAIL = 'meetings-admin@synapseos.test';
const ADMIN_PASSWORD = 'meetings-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';

interface Session {
  accessToken: string;
  userId: string;
}

class ScriptedTranscriber extends Transcriber {
  outcome: TranscriptionResult | Error = {
    detectedLanguage: 'English',
    durationMs: 95_000,
    segments: [
      { startMs: 0, endMs: 4_000, speaker: null, text: 'Morning all, quick sync on the billing migration.' },
      { startMs: 4_000, endMs: 9_500, speaker: null, text: 'Sam will draft the rollback runbook by Friday.' },
    ],
  };

  get isAvailable(): boolean {
    return true;
  }

  async transcribe(): Promise<TranscriptionResult> {
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

describe('Phase 6a — Meetings', () => {
  const transcriber = new ScriptedTranscriber();
  let harness: TestHarness;
  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;

  beforeAll(async () => {
    harness = await TestHarness.start([], [{ provide: Transcriber, useValue: transcriber }]);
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

  const as = (session: Session) => ({
    get: (url: string) => harness.http.get(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`),
    post: (url: string, body?: object) =>
      harness.http.post(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`).send(body),
    patch: (url: string, body: object) =>
      harness.http.patch(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`).send(body),
    delete: (url: string) =>
      harness.http.delete(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`),
  });

  /** Reserve → PUT to the presigned URL → return the id. What a browser does. */
  const uploadRecording = async (
    session: Session,
    extra: { title?: string; language?: string } = {},
  ): Promise<string> => {
    const audio = Buffer.from('ID3 pretend this is an mp3 recording of a meeting', 'utf8');
    const ticket = await as(session).post('/meetings/upload-url', {
      filename: 'billing-sync.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: audio.length,
      ...extra,
    });
    expect(ticket.status, JSON.stringify(ticket.body)).toBe(201);

    const put = await fetch(ticket.body.uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(audio),
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(audio.length) },
    });
    expect(put.ok, `upload failed: ${put.status}`).toBe(true);
    return ticket.body.meetingId as string;
  };

  /** Upload, confirm, and run the transcription stage the worker would run. */
  const transcribedMeeting = async (session: Session): Promise<string> => {
    const meetingId = await uploadRecording(session);
    expect((await as(session).post(`/meetings/${meetingId}/confirm`)).status).toBe(200);
    await runTranscription(meetingId, session.userId);
    return meetingId;
  };

  const runTranscription = (meetingId: string, ownerId: string, finalAttempt = true) =>
    harness.app.get(ProcessMeetingStageUseCase).execute({
      meetingId: MeetingId(meetingId),
      ownerId: UserId(ownerId),
      stage: 'TRANSCRIBE',
      finalAttempt,
    });

  /** The real search projection, invoked as the queue would invoke it. */
  const indexViaWorker = (meetingId: string) =>
    (harness.app.get(SearchIndexingWorker) as unknown as {
      handle(job: { data: object }): Promise<void>;
    }).handle({ data: { aggregateType: 'Meeting', aggregateId: meetingId } });

  beforeEach(async () => {
    transcriber.outcome = new ScriptedTranscriber().outcome;
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Meetings Admin',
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
    hr = await onboard(admin, { email: 'meet-hr@synapseos.test', displayName: 'Hema Rao', role: 'HR' });
    employee = await onboard(hr, {
      email: 'meet-employee@synapseos.test',
      displayName: 'Priya Raman',
      role: 'EMPLOYEE',
    });
    colleague = await onboard(hr, {
      email: 'meet-colleague@synapseos.test',
      displayName: 'Sam Okafor',
      role: 'EMPLOYEE',
    });
  });

  describe('upload and transcription', () => {
    it('uploads to the audio bucket, confirms, and queues transcription', async () => {
      const meetingId = await uploadRecording(employee, { title: 'Billing migration sync', language: 'en' });

      const confirmed = await as(employee).post(`/meetings/${meetingId}/confirm`);
      expect(confirmed.status).toBe(200);
      expect(confirmed.body).toMatchObject({
        title: 'Billing migration sync',
        status: 'TRANSCRIBING',
        isProcessing: true,
        languageHint: 'en',
      });

      // Recordings land in their own bucket, not alongside documents.
      const row = await harness.prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } });
      expect((await harness.app.get(AudioStorage).head(row.storageKey)).exists).toBe(true);

      const events = await harness.prisma.outboxEvent.findMany({ where: { aggregateId: meetingId } });
      expect(events.map((event) => event.eventName)).toEqual(['meetings.transcription_requested']);
    });

    it('stores the transcript and serves it in order', async () => {
      const meetingId = await transcribedMeeting(employee);

      const meeting = await as(employee).get(`/meetings/${meetingId}`);
      expect(meeting.body).toMatchObject({
        status: 'READY',
        isProcessing: false,
        detectedLanguage: 'English',
        durationMs: 95_000,
        segmentCount: 2,
      });

      const transcript = await as(employee).get(`/meetings/${meetingId}/transcript`);
      expect(transcript.status).toBe(200);
      expect(transcript.body.segments).toEqual([
        { startMs: 0, endMs: 4_000, speaker: null, text: 'Morning all, quick sync on the billing migration.' },
        { startMs: 4_000, endMs: 9_500, speaker: null, text: 'Sam will draft the rollback runbook by Friday.' },
      ]);
    });

    it('does not duplicate the transcript when a job is redelivered', async () => {
      const meetingId = await transcribedMeeting(employee);
      expect(await runTranscription(meetingId, employee.userId)).toBe('skipped');
      expect(await harness.prisma.transcriptSegment.count({ where: { meetingId } })).toBe(2);
    });

    it('refuses the transcript before transcription finishes', async () => {
      const meetingId = await uploadRecording(employee);
      await as(employee).post(`/meetings/${meetingId}/confirm`);

      const response = await as(employee).get(`/meetings/${meetingId}/transcript`);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('meetings.transcript_not_ready');
    });

    it('refuses to confirm when nothing was uploaded', async () => {
      const ticket = await as(employee).post('/meetings/upload-url', {
        filename: 'never-sent.m4a',
        mimeType: 'audio/x-m4a',
        sizeBytes: 1_234,
      });
      const response = await as(employee).post(`/meetings/${ticket.body.meetingId}/confirm`);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('meetings.upload_missing');
    });

    it('rejects an unsupported type and an oversized recording before issuing a URL', async () => {
      const pdf = await as(employee).post('/meetings/upload-url', {
        filename: 'notes.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 100,
      });
      expect(pdf.status).toBe(400);

      const huge = await as(employee).post('/meetings/upload-url', {
        filename: 'all-hands.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 600 * 1024 * 1024,
      });
      expect(huge.status).toBe(400);
      expect(await harness.prisma.meeting.count()).toBe(0);
    });
  });

  describe('failure and retry', () => {
    it('shows a permanent failure, and a retry queues a fresh job', async () => {
      transcriber.outcome = new TranscriptionFailed('This file could not be read as an audio or video recording', false);
      const meetingId = await uploadRecording(employee);
      await as(employee).post(`/meetings/${meetingId}/confirm`);
      expect(await runTranscription(meetingId, employee.userId, false)).toBe('failed');

      const failed = await as(employee).get(`/meetings/${meetingId}`);
      expect(failed.body).toMatchObject({
        status: 'FAILED_TRANSCRIPTION',
        failureReason: 'This file could not be read as an audio or video recording',
      });

      const retried = await as(employee).post(`/meetings/${meetingId}/retry`);
      expect(retried.status).toBe(200);
      expect(retried.body.status).toBe('TRANSCRIBING');

      // Two requests → two outbox rows → two distinct jobs. The second is what
      // makes the retry actually run.
      const requests = await harness.prisma.outboxEvent.count({
        where: { aggregateId: meetingId, eventName: 'meetings.transcription_requested' },
      });
      expect(requests).toBe(2);

      transcriber.outcome = new ScriptedTranscriber().outcome;
      expect(await runTranscription(meetingId, employee.userId)).toBe('done');
    });

    it('refuses to retry a meeting that has not failed', async () => {
      const meetingId = await transcribedMeeting(employee);
      const response = await as(employee).post(`/meetings/${meetingId}/retry`);
      expect(response.status).toBe(409);
    });
  });

  describe('search', () => {
    it('finds a meeting by what was said in it', async () => {
      const meetingId = await transcribedMeeting(employee);
      await indexViaWorker(meetingId);

      const response = await as(employee).get('/search?q=rollback%20runbook&type=MEETING');
      expect(response.status).toBe(200);
      expect(response.body.hits).toEqual([
        expect.objectContaining({ entityType: 'MEETING', entityId: meetingId, title: 'billing-sync' }),
      ]);
    });

    it("never surfaces a colleague's meeting", async () => {
      const meetingId = await transcribedMeeting(colleague);
      await indexViaWorker(meetingId);

      const response = await as(employee).get('/search?q=rollback');
      expect(response.body.hits).toEqual([]);
    });

    it('records a re-index when a transcribed meeting is renamed, and removal on delete', async () => {
      const meetingId = await transcribedMeeting(employee);

      const renamed = await as(employee).patch(`/meetings/${meetingId}`, { title: 'Billing cutover' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.title).toBe('Billing cutover');

      expect((await as(employee).delete(`/meetings/${meetingId}`)).status).toBe(204);

      const events = await harness.prisma.outboxEvent.findMany({
        where: { aggregateId: meetingId },
        orderBy: { occurredAt: 'asc' },
      });
      expect(events.map((event) => event.eventName)).toEqual([
        'meetings.transcription_requested',
        'meetings.indexable',
        'meetings.indexable',
        'meetings.deleted',
      ]);
    });
  });

  describe('cross-workspace isolation', () => {
    it("hides a colleague's meeting from every path", async () => {
      const meetingId = await transcribedMeeting(colleague);

      for (const path of ['', '/transcript', '/audio-url']) {
        const response = await as(employee).get(`/meetings/${meetingId}${path}`);
        expect(response.status, path).toBe(404);
      }
      expect((await as(employee).patch(`/meetings/${meetingId}`, { title: 'Mine now' })).status).toBe(404);
      expect((await as(employee).delete(`/meetings/${meetingId}`)).status).toBe(404);
      expect((await as(employee).get('/meetings')).body.total).toBe(0);
    });

    it('refuses an ADMIN reading an employee workspace', async () => {
      const response = await as(admin).get(`/meetings?subjectUserId=${employee.userId}`);
      // 404, not 403 — same as documents: the refusal does not confirm the
      // workspace exists.
      expect(response.status).toBe(404);
    });

    it('lets HR read with elevated access, and audits it', async () => {
      const meetingId = await transcribedMeeting(employee);

      const response = await as(hr).get(
        `/meetings/${meetingId}/transcript?subjectUserId=${employee.userId}&justification=Grievance%20review`,
      );
      expect(response.status).toBe(200);

      const entries = await harness.prisma.auditEntry.findMany({
        where: { action: 'WORKSPACE_ELEVATED_ACCESS' },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.justification).toBe('Grievance review');
    });
  });

  describe('playback and delete', () => {
    it('issues a working audio URL', async () => {
      const meetingId = await transcribedMeeting(employee);
      const link = await as(employee).get(`/meetings/${meetingId}/audio-url`);
      expect(link.status).toBe(200);

      const audio = await fetch(link.body.url);
      expect(audio.ok).toBe(true);
      expect(await audio.text()).toMatch(/pretend this is an mp3/);
    });

    it('removes the row, the transcript and the recording', async () => {
      const meetingId = await transcribedMeeting(employee);
      const row = await harness.prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } });

      expect((await as(employee).delete(`/meetings/${meetingId}`)).status).toBe(204);
      expect(await harness.prisma.meeting.count()).toBe(0);
      expect(await harness.prisma.transcriptSegment.count()).toBe(0);
      expect((await harness.app.get(AudioStorage).head(row.storageKey)).exists).toBe(false);
    });
  });

  it('requires authentication', async () => {
    expect((await harness.http.get(`${API}/meetings`)).status).toBe(401);
  });
});
