import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { auditApi } from '../../api/endpoints';
import { AuditEntryResponse } from '../../api/types';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/Table';
import { Badge, Card, Skeleton } from '../../components/ui/Misc';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { formatDate } from '../../lib/utils';
import { formatDistanceToNow } from 'date-fns';
import { Info, Search } from 'lucide-react';

export function AuditLog() {
  const [actorFilter, setActorFilter] = useState('');
  const [subjectFilter, setSubjectFilter] = useState('');
  const [pages, setPages] = useState<AuditEntryResponse[][]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);

  const { isLoading, isError, isFetching } = useQuery({
    queryKey: ['audit', actorFilter, subjectFilter, cursor],
    queryFn: async () => {
      const data = await auditApi.list({
        actorUserId: actorFilter || undefined,
        subjectUserId: subjectFilter || undefined,
        before: cursor
      });
      // Append new page to existing pages if cursor was used, else replace
      if (cursor) {
        setPages(prev => [...prev, data]);
      } else {
        setPages([data]);
      }
      return data;
    },
  });

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setCursor(undefined); // Reset pagination on new search
  };

  const loadMore = () => {
    const lastPage = pages[pages.length - 1];
    if (lastPage && lastPage.length > 0) {
      const lastItem = lastPage[lastPage.length - 1];
      setCursor(lastItem.occurredAt);
    }
  };

  const allEntries = pages.flat();
  const hasMore = pages.length > 0 && pages[pages.length - 1].length === 50; // default limit is 50

  const renderAction = (action: string) => {
    if (action === 'WORKSPACE_ELEVATED_ACCESS') {
      return <Badge className="bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300 ring-1 ring-purple-500/20">{action}</Badge>;
    }
    return <Badge>{action}</Badge>;
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Audit Log</h1>
        <p className="text-sm text-text-secondary">Security and access event history.</p>
      </div>

      <div className="bg-bg-secondary p-4 rounded-md flex gap-3 text-text-secondary text-sm border">
        <Info className="shrink-0 mt-0.5" size={16} />
        <p>This log is append-only and immutable. It records all elevated access grants, account lifecycle events, and security violations. It cannot be edited or deleted by any role.</p>
      </div>

      <form onSubmit={handleSearch} className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" size={16} />
          <Input 
            placeholder="Filter by Actor User ID" 
            className="pl-9"
            value={actorFilter}
            onChange={(e) => setActorFilter(e.target.value)}
          />
        </div>
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" size={16} />
          <Input 
            placeholder="Filter by Subject User ID" 
            className="pl-9"
            value={subjectFilter}
            onChange={(e) => setSubjectFilter(e.target.value)}
          />
        </div>
        <Button type="submit" variant="secondary">Filter</Button>
      </form>

      <div className="rounded-md border bg-bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Action</TableHead>
              <TableHead>Actor</TableHead>
              <TableHead>Subject</TableHead>
              <TableHead>Justification</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && !allEntries.length ? (
              Array.from({ length: 10 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                  <TableCell><Skeleton className="h-6 w-32 rounded-full" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-48" /></TableCell>
                </TableRow>
              ))
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-color-danger-text">
                  Failed to load audit logs.
                </TableCell>
              </TableRow>
            ) : allEntries.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="h-32 text-center text-text-secondary">
                  No audit entries found.
                </TableCell>
              </TableRow>
            ) : (
              allEntries.map((entry, idx) => (
                <TableRow key={`${entry.id}-${idx}`}>
                  <TableCell>
                    <span 
                      className="cursor-help border-b border-dashed border-text-muted text-text-secondary" 
                      title={formatDate(entry.occurredAt)}
                    >
                      {formatDistanceToNow(new Date(entry.occurredAt), { addSuffix: true })}
                    </span>
                  </TableCell>
                  <TableCell>{renderAction(entry.action)}</TableCell>
                  <TableCell>
                    <div className="font-medium text-sm">{entry.actorDisplayName}</div>
                    <div className="text-xs text-text-muted font-mono">{entry.actorUserId.split('-')[0]}...</div>
                  </TableCell>
                  <TableCell>
                    {entry.subjectDisplayName ? (
                      <>
                        <div className="font-medium text-sm">{entry.subjectDisplayName}</div>
                        <div className="text-xs text-text-muted font-mono">{entry.subjectUserId?.split('-')[0]}...</div>
                      </>
                    ) : (
                      <span className="text-text-muted text-sm">—</span>
                    )}
                  </TableCell>
                  <TableCell className="text-text-secondary text-sm max-w-xs truncate" title={entry.justification || ''}>
                    {entry.justification || <span className="text-text-muted italic">None</span>}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        
        {hasMore && (
          <div className="p-4 border-t flex justify-center">
            <Button variant="secondary" onClick={loadMore} isLoading={isFetching}>
              Load more
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
