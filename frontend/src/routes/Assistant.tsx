import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { formatDistanceToNow } from 'date-fns';
import { Bot, Check, CheckSquare, FileText, Loader2, MessageSquarePlus, Mic, Send, Trash2, X } from 'lucide-react';
import { AppError } from '../api/client';
import { assistant } from '../api/endpoints';
import { ChatMessageResponse, CitationResponse, PendingActionResponse } from '../api/types';
import { Button } from '../components/ui/Button';
import { streamChat } from '../lib/chat-stream';
import { cn } from '../lib/cn';
import { useWorkspace } from '../workspace/useWorkspace';

const SPECIALIST: Record<string, string> = {
  task: 'tasks',
  meeting: 'meetings',
  document: 'documents',
  search: 'search',
};

const EXAMPLES = [
  'What is overdue, and what should I do first?',
  'Summarise my last meeting and list my open tasks.',
  'Create tasks from my last meeting’s action items.',
  'What does my handover document say about on-call?',
];

interface Progress {
  agent: string;
  query: string;
  done: boolean;
  ok: boolean;
}

/**
 * The chat surface (Phase 8). One more place to work — everything here can
 * also be done from the normal screens. Proposed changes are shown as cards
 * the user confirms or cancels; nothing changes until they do.
 */
export default function Assistant() {
  const { conversationId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { elevated } = useWorkspace();
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<{ message: string; progress: Progress[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const { data: conversations } = useQuery({ queryKey: ['assistant', 'conversations'], queryFn: assistant.conversations });
  const { data: detail } = useQuery({
    queryKey: ['assistant', 'conversation', conversationId],
    queryFn: () => assistant.conversation(conversationId!),
    enabled: conversationId !== undefined,
  });

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: 'smooth' });
  }, [detail?.messages.length, pending?.progress.length]);

  const removeConversation = useMutation({
    mutationFn: (id: string) => assistant.removeConversation(id),
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: ['assistant', 'conversations'] });
      if (id === conversationId) navigate('/assistant');
    },
  });

  const send = async (message: string) => {
    const text = message.trim();
    if (text === '' || pending !== null) return;
    setDraft('');
    setError(null);
    setPending({ message: text, progress: [] });

    let activeConversation = conversationId;
    try {
      await streamChat(text, conversationId, (event) => {
        if (event.type === 'conversation') {
          activeConversation = event.conversationId;
        } else if (event.type === 'delegation_started') {
          setPending((state) => state && { ...state, progress: [...state.progress, { agent: event.agent, query: event.query, done: false, ok: false }] });
        } else if (event.type === 'delegation_finished') {
          setPending((state) =>
            state && {
              ...state,
              progress: state.progress.map((step) =>
                step.agent === event.agent && !step.done ? { ...step, done: true, ok: event.ok } : step,
              ),
            },
          );
        } else if (event.type === 'error') {
          setError(event.detail);
        }
      });
    } catch (err) {
      const problem = err as AppError;
      setError(problem.detail ?? problem.message ?? 'The assistant could not answer.');
    } finally {
      setPending(null);
      queryClient.invalidateQueries({ queryKey: ['assistant'] });
      if (activeConversation && activeConversation !== conversationId) navigate(`/assistant/${activeConversation}`);
    }
  };

  const messages = detail?.messages ?? [];
  const actionsByCreation = detail?.pendingActions ?? [];

  return (
    <div className="flex h-[calc(100vh-7.5rem)] gap-6">
      <aside className="hidden w-60 shrink-0 flex-col md:flex">
        <Button variant="secondary" className="mb-3 justify-start" onClick={() => navigate('/assistant')}>
          <MessageSquarePlus className="mr-2 h-4 w-4" /> New conversation
        </Button>
        <nav className="flex-1 space-y-0.5 overflow-y-auto">
          {conversations?.map((conversation) => (
            <div
              key={conversation.id}
              className={cn(
                'group flex items-center rounded-md text-sm',
                conversation.id === conversationId ? 'bg-bg-inactive' : 'hover:bg-bg-inactive',
              )}
            >
              <Link to={`/assistant/${conversation.id}`} className="min-w-0 flex-1 truncate px-2 py-1.5">
                {conversation.title}
                <span className="block text-xs text-text-muted">
                  {formatDistanceToNow(new Date(conversation.updatedAt), { addSuffix: true })}
                </span>
              </Link>
              <button
                onClick={() => removeConversation.mutate(conversation.id)}
                className="mr-1 hidden p-1 text-text-muted hover:text-status-destructive group-hover:block"
                aria-label="Delete conversation"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </nav>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col rounded-lg border border-border-subtle bg-bg-surface">
        <div className="flex-1 space-y-5 overflow-y-auto p-4 sm:p-6">
          {messages.length === 0 && pending === null && (
            <div className="mx-auto max-w-lg py-10 text-center">
              <Bot className="mx-auto h-8 w-8 text-accent" />
              <h1 className="mt-3 text-lg font-semibold">
                {elevated ? `Ask about ${elevated.subjectName}'s workspace` : 'Ask about your workspace'}
              </h1>
              <p className="mt-1 text-sm text-text-muted">
                Answers come from your tasks, documents and meetings, with links to the sources. Changes are only ever
                proposed — you confirm them.
              </p>
              <div className="mt-6 grid gap-2 text-left">
                {EXAMPLES.map((example) => (
                  <button
                    key={example}
                    onClick={() => void send(example)}
                    className="rounded-md border border-border-subtle px-3 py-2 text-sm hover:border-accent hover:bg-bg-inactive"
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((message) => (
            <React.Fragment key={message.id}>
              <Message message={message} actions={actionsFor(message, messages, actionsByCreation)} />
            </React.Fragment>
          ))}

          {pending && (
            <>
              <div className="flex justify-end">
                <p className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-accent px-3 py-2 text-sm text-white">{pending.message}</p>
              </div>
              <div className="space-y-1.5 text-sm text-text-muted">
                {pending.progress.length === 0 && (
                  <p className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Thinking…</p>
                )}
                {pending.progress.map((step, index) => (
                  <p key={index} className="flex items-center gap-2">
                    {step.done ? (
                      step.ok ? <Check className="h-4 w-4 text-status-success" /> : <X className="h-4 w-4 text-status-destructive" />
                    ) : (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    )}
                    <span>
                      {step.done ? 'Asked' : 'Asking'} the {SPECIALIST[step.agent] ?? step.agent} specialist
                      <span className="text-xs"> — “{step.query}”</span>
                    </span>
                  </p>
                ))}
              </div>
            </>
          )}

          {error && (
            <p className="rounded-md border border-status-destructive/30 bg-status-destructive/10 px-3 py-2 text-sm text-status-destructive">
              {error}
            </p>
          )}
          <div ref={bottom} />
        </div>

        <form
          className="flex items-end gap-2 border-t border-border-subtle p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void send(draft);
          }}
        >
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void send(draft);
              }
            }}
            rows={1}
            maxLength={4_000}
            placeholder="Ask anything about your tasks, documents or meetings…"
            className="max-h-40 min-h-[2.5rem] flex-1 resize-none rounded-md border border-border-subtle bg-bg-base px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          />
          <Button type="submit" disabled={pending !== null || draft.trim() === ''} aria-label="Send">
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </Button>
        </form>
      </section>
    </div>
  );
}

/** Pending actions proposed during the turn that produced this reply. */
const actionsFor = (
  message: ChatMessageResponse,
  messages: ChatMessageResponse[],
  actions: PendingActionResponse[],
): PendingActionResponse[] => {
  if (message.role !== 'ASSISTANT') return [];
  const index = messages.indexOf(message);
  const previous = messages[index - 1];
  const from = previous ? new Date(previous.createdAt).getTime() : 0;
  const to = new Date(message.createdAt).getTime();
  return actions.filter((action) => {
    const at = new Date(action.createdAt).getTime();
    return at >= from && at <= to;
  });
};

function Message({ message, actions }: { message: ChatMessageResponse; actions: PendingActionResponse[] }) {
  if (message.role === 'USER') {
    return (
      <div className="flex justify-end">
        <p className="max-w-[80%] whitespace-pre-wrap rounded-lg bg-accent px-3 py-2 text-sm text-white">{message.content}</p>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className="flex gap-3">
        <Bot className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1 space-y-2">
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{message.content}</p>
          {message.citations.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {message.citations.map((citation) => (
                <React.Fragment key={`${citation.type}:${citation.id}`}>
                  <Citation citation={citation} />
                </React.Fragment>
              ))}
            </div>
          )}
          {actions.map((action) => (
            <React.Fragment key={action.id}>
              <ProposedChange action={action} />
            </React.Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}

function Citation({ citation }: { citation: CitationResponse }) {
  const Icon = citation.type === 'TASK' ? CheckSquare : citation.type === 'MEETING' ? Mic : FileText;
  const to = citation.type === 'TASK' ? '/tasks' : citation.type === 'MEETING' ? `/meetings/${citation.id}` : `/documents/${citation.id}`;
  return (
    <Link
      to={to}
      className="inline-flex max-w-[16rem] items-center gap-1 rounded-full border border-border-subtle px-2 py-0.5 text-xs text-text-muted hover:border-accent hover:text-text-base"
    >
      <Icon className="h-3 w-3 shrink-0" />
      <span className="truncate">{citation.title}</span>
    </Link>
  );
}

/** The write-confirmation gate, as the user sees it. */
function ProposedChange({ action }: { action: PendingActionResponse }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const resolve = useMutation({
    mutationFn: (confirm: boolean) => (confirm ? assistant.confirm(action.id) : assistant.cancel(action.id)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['assistant'] });
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    },
    onError: (err: AppError) => setError(err.detail ?? 'Could not complete this'),
  });

  return (
    <div className="rounded-md border border-border-subtle bg-bg-base p-3 text-sm">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="min-w-0">
          <span className="text-xs font-medium uppercase tracking-wide text-text-muted">Proposed change</span>
          <span className="block">{action.summary}</span>
        </p>
        {action.status === 'PENDING' ? (
          <div className="flex shrink-0 gap-1.5">
            <Button size="sm" onClick={() => resolve.mutate(true)} disabled={resolve.isPending}>Confirm</Button>
            <Button size="sm" variant="ghost" onClick={() => resolve.mutate(false)} disabled={resolve.isPending}>Cancel</Button>
          </div>
        ) : (
          <span
            className={cn(
              'shrink-0 text-xs font-medium',
              action.status === 'CONFIRMED' && 'text-status-success',
              action.status === 'FAILED' && 'text-status-destructive',
              action.status === 'CANCELLED' && 'text-text-muted',
            )}
          >
            {action.status === 'CONFIRMED' ? 'Done' : action.status === 'FAILED' ? `Failed: ${action.result?.error ?? ''}` : 'Cancelled'}
          </span>
        )}
      </div>
      {error && <p className="mt-2 text-xs text-status-destructive">{error}</p>}
    </div>
  );
}
