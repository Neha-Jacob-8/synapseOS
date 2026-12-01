import React, { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { format } from 'date-fns';
import { AlertCircle, Loader2, Mic, Search, Upload } from 'lucide-react';
import { meetings } from '../api/endpoints';
import { MeetingResponse } from '../api/types';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { useDebounce } from '../lib/hooks';
import { formatDuration, uploadToPresignedUrl } from '../lib/upload';

/** Matches the API's accepted types (meetings/domain/audio-format.ts). */
const ACCEPTED = '.mp3,.m4a,.mp4,.wav,.webm,.ogg,.flac,audio/*,video/mp4,video/webm';
const MAX_BYTES = 500 * 1024 * 1024;

export const meetingStatusLabel: Record<MeetingResponse['status'], string> = {
  AWAITING_UPLOAD: 'Waiting for upload',
  TRANSCRIBING: 'Transcribing',
  SUMMARISING: 'Summarising',
  READY: 'Ready',
  FAILED_TRANSCRIPTION: 'Transcription failed',
  FAILED_SUMMARY: 'Summary failed',
};

export const meetingStatusVariant = (status: MeetingResponse['status']): 'success' | 'destructive' | 'pending' =>
  status === 'READY' ? 'success' : status.startsWith('FAILED') ? 'destructive' : 'pending';

export default function Meetings() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const debounced = useDebounce(search, 300);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['meetings', 'list', debounced],
    queryFn: () => meetings.list({ search: debounced || undefined, limit: 100 }),
    // Keep processing meetings moving without a reload.
    refetchInterval: (query) => (query.state.data?.items.some((meeting) => meeting.isProcessing) ? 5_000 : false),
  });

  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > MAX_BYTES) throw new Error('Recordings can be at most 500 MB.');
      const ticket = await meetings.uploadUrl({
        filename: file.name,
        // Browsers report .m4a inconsistently; the API sniffs nothing for audio,
        // so send what the browser says, falling back on the extension.
        mimeType: file.type || (file.name.toLowerCase().endsWith('.m4a') ? 'audio/x-m4a' : 'audio/mpeg'),
        sizeBytes: file.size,
      });
      setProgress(0);
      await uploadToPresignedUrl(ticket.uploadUrl, file, setProgress);
      return meetings.confirm(ticket.meetingId);
    },
    onSuccess: (meeting) => {
      queryClient.invalidateQueries({ queryKey: ['meetings'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      navigate(`/meetings/${meeting.id}`);
    },
    onError: (err: Error) => setError(err.message || 'Upload failed'),
    onSettled: () => {
      setProgress(null);
      if (fileInput.current) fileInput.current.value = '';
    },
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-text-base">Meetings</h1>
          <p className="mt-1 text-sm text-text-muted">
            Upload a recording to get a transcript, a summary, and action items to turn into tasks.
          </p>
        </div>
        <div>
          <input
            ref={fileInput}
            type="file"
            accept={ACCEPTED}
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) {
                setError(null);
                upload.mutate(file);
              }
            }}
          />
          <Button onClick={() => fileInput.current?.click()} disabled={upload.isPending}>
            {upload.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
            {progress !== null ? `Uploading ${progress}%` : upload.isPending ? 'Starting…' : 'Upload recording'}
          </Button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-md border border-status-destructive/30 bg-status-destructive/10 px-4 py-2 text-sm text-status-destructive">
          <AlertCircle className="h-4 w-4" /> {error}
        </div>
      )}

      <div className="relative max-w-sm">
        <Search className="absolute left-3 top-2.5 h-4 w-4 text-text-muted" />
        <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Filter by title" className="pl-9" />
      </div>

      {isLoading ? (
        <div className="space-y-2">
          {[1, 2, 3].map((row) => (
            <div key={row} className="h-16 rounded-md bg-bg-inactive animate-pulse" />
          ))}
        </div>
      ) : data?.items.length === 0 ? (
        <div className="rounded-lg border-2 border-dashed border-border-subtle py-16 text-center">
          <Mic className="mx-auto h-8 w-8 text-text-muted" />
          <p className="mt-3 text-sm font-medium">{debounced ? 'No meetings match that title.' : 'No meetings yet'}</p>
          {!debounced && (
            <p className="mt-1 text-sm text-text-muted">MP3, M4A, WAV, WebM, OGG, FLAC or MP4 — up to 500 MB and 4 hours.</p>
          )}
        </div>
      ) : (
        <ul className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-bg-surface">
          {data?.items.map((meeting) => (
            <li key={meeting.id}>
              <Link to={`/meetings/${meeting.id}`} className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-bg-inactive">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{meeting.title}</p>
                  <p className="mt-0.5 text-xs text-text-muted">
                    {format(new Date(meeting.recordedAt ?? meeting.uploadedAt), 'MMM d, yyyy')}
                    {meeting.durationMs !== null && ` · ${formatDuration(meeting.durationMs)}`}
                  </p>
                </div>
                <Badge variant={meetingStatusVariant(meeting.status)} className="shrink-0">
                  {meeting.isProcessing && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                  {meetingStatusLabel[meeting.status]}
                </Badge>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
