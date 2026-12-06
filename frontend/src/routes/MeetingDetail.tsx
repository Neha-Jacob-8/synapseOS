import React, { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { format } from 'date-fns';
import { AlertCircle, ArrowLeft, Check, Loader2, Pencil, RefreshCw, RotateCcw, Trash2, Undo2, X } from 'lucide-react';
import { AppError } from '../api/client';
import { meetings } from '../api/endpoints';
import { ActionItemResponse, TaskPriority, TranscriptSegmentResponse } from '../api/types';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/Card';
import { Input, Label } from '../components/ui/Input';
import { formatDuration, formatTimestamp } from '../lib/upload';
import { meetingStatusLabel, meetingStatusVariant } from './Meetings';

export default function MeetingDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const audio = useRef<HTMLAudioElement>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);

  const { data: meeting, isLoading, error } = useQuery({
    queryKey: ['meetings', id],
    queryFn: () => meetings.get(id),
    refetchInterval: (query) => (query.state.data?.isProcessing ? 4_000 : false),
  });

  const { data: transcript } = useQuery({
    queryKey: ['meetings', id, 'transcript'],
    queryFn: () => meetings.transcript(id),
    enabled: meeting?.hasTranscript === true,
  });

  const { data: items } = useQuery({
    queryKey: ['meetings', id, 'action-items'],
    queryFn: () => meetings.actionItems(id),
    enabled: meeting?.status === 'READY',
  });

  const retry = useMutation({
    mutationFn: () => meetings.retry(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['meetings', id] }),
  });

  const regenerate = useMutation({
    mutationFn: () => meetings.regenerateSummary(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meetings', id] });
    },
  });

  const remove = useMutation({
    mutationFn: () => meetings.remove(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['meetings'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      navigate('/meetings');
    },
  });

  /**
   * The audio URL is short-lived, so it is fetched on first play, not on load.
   * The element's src is set here and NOT bound through React: React setting
   * the same URL again after render restarts the load and aborts the play()
   * in flight ("play() request was interrupted by a new load request").
   */
  const playFrom = async (ms: number) => {
    const element = audio.current;
    if (element === null) return;
    if (audioUrl === null) {
      const { url } = await meetings.audioUrl(id);
      element.src = url;
      setAudioUrl(url);
      await new Promise<void>((resolve, reject) => {
        element.addEventListener('loadedmetadata', () => resolve(), { once: true });
        element.addEventListener('error', () => reject(new Error('The recording could not be loaded')), { once: true });
      });
    }
    element.currentTime = ms / 1000;
    // Browsers may refuse autoplay; the controls are visible either way.
    element.play().catch(() => undefined);
  };

  // Corrections are possible once the meeting is processed and nothing is running.
  const editable = meeting?.status === 'READY' || meeting?.status === 'FAILED_SUMMARY';

  if (isLoading) return <div className="flex justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-text-muted" /></div>;
  if (error || !meeting) {
    return (
      <div className="py-20 text-center text-sm text-text-muted">
        This meeting does not exist, or is not in this workspace. <Link to="/meetings" className="text-accent hover:underline">Back to meetings</Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <Link to="/meetings" className="inline-flex items-center text-sm text-text-muted hover:text-text-base">
        <ArrowLeft className="mr-1 h-4 w-4" /> Meetings
      </Link>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-text-base">{meeting.title}</h1>
          <p className="mt-1 text-sm text-text-muted">
            {format(new Date(meeting.recordedAt ?? meeting.uploadedAt), 'EEEE, MMM d, yyyy')}
            {meeting.durationMs !== null && ` · ${formatDuration(meeting.durationMs)}`}
            {meeting.detectedLanguage && ` · ${meeting.detectedLanguage}`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge variant={meetingStatusVariant(meeting.status)}>
            {meeting.isProcessing && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
            {meetingStatusLabel[meeting.status]}
          </Badge>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => window.confirm('Delete this meeting, its transcript and the recording? Tasks already accepted from it are kept.') && remove.mutate()}
            aria-label="Delete meeting"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {meeting.failureReason && (
        <div className="flex flex-col gap-3 rounded-md border border-status-destructive/30 bg-status-destructive/10 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2 text-status-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {meeting.failureReason}
              {meeting.status === 'FAILED_SUMMARY' && ' The transcript is still available below.'}
            </span>
          </div>
          <Button size="sm" variant="secondary" onClick={() => retry.mutate()} disabled={retry.isPending}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Retry {meeting.status === 'FAILED_SUMMARY' ? 'summary' : 'transcription'}
          </Button>
        </div>
      )}

      {meeting.isProcessing && (
        <p className="flex items-center gap-2 text-sm text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin" />
          {meeting.status === 'TRANSCRIBING'
            ? 'Transcribing — long recordings take a few minutes. You can leave this page.'
            : 'Writing the summary and finding action items…'}
        </p>
      )}

      <audio ref={audio} controls={audioUrl !== null} className={audioUrl === null ? 'hidden' : 'w-full'} />
      {audioUrl === null && meeting.status !== 'AWAITING_UPLOAD' && (
        <Button variant="secondary" size="sm" onClick={() => void playFrom(0)}>Play recording</Button>
      )}

      {meeting.summaryOutdated && (
        <div className="flex flex-col gap-3 rounded-md border border-status-pending/30 bg-status-pending/10 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
          <span>
            The transcript was corrected after this summary was written, so the summary and action items may
            still reflect the original wording.
          </span>
          <Button size="sm" variant="secondary" onClick={() => regenerate.mutate()} disabled={regenerate.isPending}>
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Regenerate summary
          </Button>
        </div>
      )}

      {meeting.summary && (
        <Card>
          <CardHeader><CardTitle>Summary</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm leading-relaxed">{meeting.summary}</p>
            {meeting.keyPoints && meeting.keyPoints.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {meeting.keyPoints.map((point) => <li key={point}>{point}</li>)}
              </ul>
            )}
            <p className="text-xs text-text-muted">Written by AI from the transcript — check the transcript for anything important.</p>
          </CardContent>
        </Card>
      )}

      {items && (
        <Card>
          <CardHeader>
            <CardTitle>Action items</CardTitle>
            <p className="text-xs text-text-muted mt-1">
              Accepting creates a task in this workspace's task list — never in the named person's. Edit it first if you like.
            </p>
          </CardHeader>
          <CardContent>
            {items.length === 0 ? (
              <p className="py-4 text-sm text-text-muted">No action items were found in this meeting.</p>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {items.map((item) => (
                  <React.Fragment key={item.id}>
                    <ActionItemRow meetingId={id} item={item} onJump={playFrom} />
                  </React.Fragment>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {transcript && (
        <Card>
          <CardHeader>
            <CardTitle>Transcript</CardTitle>
            <p className="text-xs text-text-muted mt-1">
              Select a timestamp to play from there. Speakers are not identified.
              {editable && ' Misheard something? Use the pencil on a line to correct it.'}
            </p>
          </CardHeader>
          <CardContent>
            {transcript.segments.length === 0 ? (
              <p className="text-sm text-text-muted">No speech was detected.</p>
            ) : (
              <div className="max-h-[32rem] space-y-1.5 overflow-y-auto pr-2">
                {transcript.segments.map((segment) => (
                  <React.Fragment key={segment.position}>
                    <TranscriptLine meetingId={id} line={segment} editable={editable} onJump={playFrom} />
                  </React.Fragment>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** One transcript line: play from it, correct it, or revert a correction. */
function TranscriptLine({
  meetingId,
  line,
  editable,
  onJump,
}: {
  meetingId: string;
  line: TranscriptSegmentResponse;
  editable: boolean;
  onJump: (ms: number) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(line.text);
  const [error, setError] = useState<string | null>(null);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['meetings', meetingId] });
  };

  const save = useMutation({
    mutationFn: () => meetings.correctLine(meetingId, line.position, draft),
    onSuccess: () => {
      setEditing(false);
      setError(null);
      refresh();
    },
    onError: (err: AppError) => setError(err.detail ?? 'Could not save the correction'),
  });

  const revert = useMutation({
    mutationFn: () => meetings.revertLine(meetingId, line.position),
    onSuccess: refresh,
    onError: (err: AppError) => setError(err.detail ?? 'Could not revert'),
  });

  return (
    <div className="group flex gap-3 text-sm leading-relaxed">
      <button
        onClick={() => void onJump(line.startMs)}
        className="mt-0.5 shrink-0 self-start font-mono text-xs tabular-nums text-accent hover:underline"
      >
        {formatTimestamp(line.startMs)}
      </button>
      {editing ? (
        <form
          className="flex-1 space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={2_000}
            rows={2}
            autoFocus
            aria-label="Corrected line"
            className="w-full rounded-md border border-border-subtle bg-bg-base px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={save.isPending || draft.trim() === ''}>Save correction</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setEditing(false); setDraft(line.text); setError(null); }}>
              Cancel
            </Button>
          </div>
          {error && <p className="text-xs text-status-destructive">{error}</p>}
        </form>
      ) : (
        <div className="min-w-0 flex-1">
          <span>{line.text}</span>
          {line.edited && (
            <span className="ml-2 text-xs text-text-muted" title={`Originally: ${line.originalText ?? ''}`}>
              (edited)
            </span>
          )}
          {editable && (
            <span className="ml-2 inline-flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              <button
                onClick={() => { setDraft(line.text); setEditing(true); }}
                className="rounded p-0.5 text-text-muted hover:text-text-base"
                aria-label="Correct this line"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
              {line.edited && (
                <button
                  onClick={() => revert.mutate()}
                  disabled={revert.isPending}
                  className="rounded p-0.5 text-text-muted hover:text-text-base"
                  aria-label="Revert to the original"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                </button>
              )}
            </span>
          )}
          {error && !editing && <p className="text-xs text-status-destructive">{error}</p>}
        </div>
      )}
    </div>
  );
}

function ActionItemRow({
  meetingId,
  item,
  onJump,
}: {
  meetingId: string;
  item: ActionItemResponse;
  onJump: (ms: number) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(item.description.slice(0, 200));
  const [priority, setPriority] = useState<TaskPriority>('MEDIUM');
  const [dueAt, setDueAt] = useState('');
  const [error, setError] = useState<string | null>(null);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['meetings', meetingId, 'action-items'] });
    queryClient.invalidateQueries({ queryKey: ['tasks'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
  };

  const accept = useMutation({
    mutationFn: (edited: boolean) =>
      meetings.acceptActionItem(
        meetingId,
        item.id,
        edited ? { title: title.trim(), priority, dueAt: dueAt ? new Date(`${dueAt}T17:00:00`).toISOString() : null } : {},
      ),
    onSuccess: () => {
      setEditing(false);
      refresh();
    },
    onError: (err: AppError) => setError(err.detail ?? 'Could not accept this item'),
  });

  const discard = useMutation({
    mutationFn: () => meetings.discardActionItem(meetingId, item.id),
    onSuccess: refresh,
    onError: (err: AppError) => setError(err.detail ?? 'Could not discard this item'),
  });

  return (
    <li className="py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className={`text-sm font-medium ${item.status === 'DISCARDED' ? 'text-text-muted line-through' : ''}`}>{item.description}</p>
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-text-muted">
            {item.assigneeName && <span>Mentioned for: {item.assigneeName}</span>}
            {item.dueHint && <span>Due: {item.dueHint}</span>}
            {item.sourceStartMs !== null && (
              <button onClick={() => void onJump(item.sourceStartMs!)} className="font-mono text-accent hover:underline">
                {formatTimestamp(item.sourceStartMs)}
              </button>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {item.status === 'ACCEPTED' ? (
            item.taskId ? (
              <Link to="/tasks"><Badge variant="success"><Check className="mr-1 h-3 w-3" />Task created</Badge></Link>
            ) : (
              <Badge variant="outline">Accepted · task since deleted</Badge>
            )
          ) : (
            <>
              <Button size="sm" onClick={() => accept.mutate(false)} disabled={accept.isPending}>
                {accept.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : 'Accept'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setEditing((open) => !open)} aria-label="Edit, then accept">
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              {item.status === 'PROPOSED' && (
                <Button size="sm" variant="ghost" onClick={() => discard.mutate()} disabled={discard.isPending} aria-label="Discard">
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {editing && item.status !== 'ACCEPTED' && (
        <form
          className="mt-3 grid gap-3 rounded-md border border-border-subtle p-3 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            accept.mutate(true);
          }}
        >
          <div>
            <Label htmlFor={`title-${item.id}`}>Task title</Label>
            <Input id={`title-${item.id}`} value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} required />
          </div>
          <div>
            <Label htmlFor={`priority-${item.id}`}>Priority</Label>
            <select
              id={`priority-${item.id}`}
              value={priority}
              onChange={(event) => setPriority(event.target.value as TaskPriority)}
              className="h-9 rounded-md border border-border-subtle bg-bg-surface px-2 text-sm"
            >
              {(['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const).map((value) => <option key={value} value={value}>{value.toLowerCase()}</option>)}
            </select>
          </div>
          <div>
            <Label htmlFor={`due-${item.id}`}>Due</Label>
            <Input id={`due-${item.id}`} type="date" value={dueAt} onChange={(event) => setDueAt(event.target.value)} />
          </div>
          <Button type="submit" size="sm" disabled={accept.isPending || title.trim() === ''}>Accept as task</Button>
        </form>
      )}

      {error && <p className="mt-2 text-xs text-status-destructive">{error}</p>}
    </li>
  );
}
