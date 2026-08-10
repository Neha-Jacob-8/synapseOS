import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { audit } from '../api/endpoints';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Lock, Search } from 'lucide-react';
import { format } from 'date-fns';

export default function Audit() {
  const [actorId, setActorId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [before, setBefore] = useState<string | undefined>(undefined);
  
  // Basic implementation. To handle cursor pagination properly with "Load more",
  // we'd use useInfiniteQuery, but we'll keep it simpler here for now.
  const { data, isLoading, refetch } = useQuery({
    queryKey: ['audit', actorId, subjectId, before],
    queryFn: () => audit.list({ 
      actorUserId: actorId || undefined, 
      subjectUserId: subjectId || undefined,
      before
    }),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-text-base">Audit Log</h1>
        <p className="text-sm text-text-muted mt-1">Immutable record of critical security and access events.</p>
      </div>

      <div className="p-4 bg-bg-inactive rounded-lg border border-border-subtle flex items-start space-x-3 text-sm text-text-muted">
        <Lock className="w-5 h-5 text-text-base shrink-0" />
        <p>
          This log is append-only. Entries cannot be modified or deleted by any user, including administrators.
          Records contain no workspace content, only access telemetry.
        </p>
      </div>

      <div className="flex gap-4 items-center bg-bg-surface p-4 rounded-lg border border-border-subtle">
        <div className="relative flex-1 max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
          <Input 
            placeholder="Actor User ID" 
            className="pl-9"
            value={actorId}
            onChange={e => setActorId(e.target.value)}
          />
        </div>
        <div className="relative flex-1 max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
          <Input 
            placeholder="Subject User ID" 
            className="pl-9"
            value={subjectId}
            onChange={e => setSubjectId(e.target.value)}
          />
        </div>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
        {isLoading ? (
          <div className="p-8 text-center text-text-muted">Loading logs...</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm whitespace-nowrap">
              <thead className="bg-bg-inactive text-text-muted border-b border-border-subtle uppercase text-[10px] tracking-wider font-semibold">
                <tr>
                  <th className="px-6 py-3">Timestamp</th>
                  <th className="px-6 py-3">Action</th>
                  <th className="px-6 py-3">Actor</th>
                  <th className="px-6 py-3">Subject</th>
                  <th className="px-6 py-3">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {data?.map((entry) => (
                  <tr key={entry.id} className="hover:bg-bg-inactive/50 transition-colors">
                    <td className="px-6 py-4 tabular-nums text-text-muted">
                      {format(new Date(entry.occurredAt), 'MMM d, yyyy HH:mm:ss')}
                    </td>
                    <td className="px-6 py-4">
                      {entry.action === 'WORKSPACE_ELEVATED_ACCESS' ? (
                        <Badge variant="destructive" className="font-semibold px-2 py-1 bg-status-destructive text-white border-none">
                          ELEVATED ACCESS
                        </Badge>
                      ) : (
                        <Badge variant="outline">{entry.action.replace(/_/g, ' ')}</Badge>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      <div className="font-medium text-text-base">{entry.actorDisplayName}</div>
                      <div className="text-xs text-text-muted font-mono">{entry.actorUserId.split('-')[0]}...</div>
                    </td>
                    <td className="px-6 py-4">
                      {entry.subjectDisplayName ? (
                        <>
                          <div className="font-medium text-text-base">{entry.subjectDisplayName}</div>
                          <div className="text-xs text-text-muted font-mono">{entry.subjectUserId?.split('-')[0]}...</div>
                        </>
                      ) : (
                        <span className="text-text-muted">-</span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      {entry.justification && (
                        <div className="text-sm max-w-xs truncate" title={entry.justification}>
                          "{entry.justification}"
                        </div>
                      )}
                      <div className="text-[10px] text-text-muted font-mono mt-1">
                        Ref: {entry.correlationId}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      
      {data && data.length > 0 && (
        <div className="flex justify-center">
          <Button 
            variant="secondary" 
            onClick={() => setBefore(data[data.length - 1].occurredAt)}
          >
            Load Older Entries
          </Button>
        </div>
      )}
    </div>
  );
}
