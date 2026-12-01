import React, { useState, useEffect } from 'react';
import { Command } from 'cmdk';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { search } from '../../api/endpoints';
import { CheckSquare, FileText, Plus, Upload, Users, Search as SearchIcon } from 'lucide-react';
import { useDebounce } from '../../lib/hooks';
import { cn } from '../../lib/cn';
import { SearchHitResponse } from '../../api/types';
import { useCapability } from '../../auth/AuthProvider';

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

// Sanitise and highlight snippet
function Snippet({ html }: { html: string }) {
  // We need to allow <mark> but escape everything else.
  // The backend gives us text with <mark>...</mark>.
  // A safe way: split by <mark> and </mark>, escape parts.
  const parts = html.split(/(<mark>|<\/mark>)/);
  let isMark = false;

  return (
    <span className="text-sm text-text-muted truncate block mt-1">
      {parts.map((part, i) => {
        if (part === '<mark>') {
          isMark = true;
          return null;
        }
        if (part === '</mark>') {
          isMark = false;
          return null;
        }
        if (!part) return null;

        return isMark ? (
          <mark key={i} className="bg-accent/20 text-accent font-medium rounded-sm px-0.5">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        );
      })}
    </span>
  );
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounce(query, 250);

  const canManageHR = useCapability('hr_account:manage');
  const canManageEmployee = useCapability('employee_account:manage');

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        onOpenChange(true);
      }
    };
    document.addEventListener('keydown', down);
    return () => document.removeEventListener('keydown', down);
  }, [onOpenChange]);

  const { data, isLoading } = useQuery({
    queryKey: ['search', debouncedQuery],
    queryFn: () => search.query({ q: debouncedQuery }),
    enabled: debouncedQuery.length > 0,
  });

  const runCommand = (command: () => void) => {
    onOpenChange(false);
    command();
  };

  const tasks = data?.hits.filter(h => h.entityType === 'TASK') || [];
  const documents = data?.hits.filter(h => h.entityType === 'DOCUMENT') || [];

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Global Command Menu"
      className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh] sm:pt-[20vh] bg-black/50 backdrop-blur-sm"
    >
      <div className="w-full max-w-2xl bg-bg-surface rounded-xl shadow-2xl border border-border-subtle overflow-hidden flex flex-col">
        <div className="flex items-center px-4 border-b border-border-subtle">
          <SearchIcon className="w-5 h-5 text-text-muted mr-3 shrink-0" />
          <Command.Input 
            value={query}
            onValueChange={setQuery}
            className="flex-1 h-14 bg-transparent outline-none text-text-base placeholder:text-text-muted text-base"
            placeholder="Search tasks, documents, or type a command..." 
          />
        </div>

        <Command.List className="max-h-[60vh] overflow-y-auto p-2">
          <Command.Empty className="py-6 text-center text-sm text-text-muted">
            {isLoading ? 'Searching...' : 'No results found.'}
          </Command.Empty>

          {!query && (
            <Command.Group heading="Quick Actions" className="px-2 py-1 text-xs font-semibold text-text-muted uppercase tracking-wider">
              <Command.Item 
                onSelect={() => runCommand(() => navigate('/tasks'))}
                className="flex items-center px-3 py-2 mt-1 rounded-md cursor-pointer aria-selected:bg-bg-inactive text-sm text-text-base"
              >
                <Plus className="w-4 h-4 mr-3 text-text-muted" />
                New task
              </Command.Item>
              <Command.Item 
                onSelect={() => runCommand(() => navigate('/documents'))}
                className="flex items-center px-3 py-2 mt-1 rounded-md cursor-pointer aria-selected:bg-bg-inactive text-sm text-text-base"
              >
                <Upload className="w-4 h-4 mr-3 text-text-muted" />
                Upload document
              </Command.Item>
              {(canManageHR || canManageEmployee) && (
                <Command.Item 
                  onSelect={() => runCommand(() => navigate('/accounts'))}
                  className="flex items-center px-3 py-2 mt-1 rounded-md cursor-pointer aria-selected:bg-bg-inactive text-sm text-text-base"
                >
                  <Users className="w-4 h-4 mr-3 text-text-muted" />
                  Go to Accounts
                </Command.Item>
              )}
            </Command.Group>
          )}

          {tasks.length > 0 && (
            <Command.Group heading="Tasks" className="px-2 py-1 mt-2 text-xs font-semibold text-text-muted uppercase tracking-wider">
              {tasks.map((hit: SearchHitResponse) => (
                <Command.Item 
                  key={hit.entityId}
                  onSelect={() => runCommand(() => navigate(`/tasks`))}
                  className="flex flex-col px-3 py-2 mt-1 rounded-md cursor-pointer aria-selected:bg-bg-inactive text-sm text-text-base"
                >
                  <div className="flex items-center justify-between w-full">
                    <div className="flex items-center">
                      <CheckSquare className="w-4 h-4 mr-3 text-text-muted shrink-0" />
                      <span className="font-medium truncate">{hit.title}</span>
                    </div>
                    {hit.matchedBy.includes('keyword') && hit.matchedBy.includes('semantic') && (
                      <span className="text-[10px] bg-accent/10 text-accent px-1.5 py-0.5 rounded ml-2 shrink-0">
                        keyword + semantic
                      </span>
                    )}
                  </div>
                  <Snippet html={hit.snippet} />
                </Command.Item>
              ))}
            </Command.Group>
          )}

          {documents.length > 0 && (
            <Command.Group heading="Documents" className="px-2 py-1 mt-2 text-xs font-semibold text-text-muted uppercase tracking-wider">
              {documents.map((hit: SearchHitResponse) => (
                <Command.Item 
                  key={hit.entityId}
                  onSelect={() => runCommand(() => navigate(`/documents/${hit.entityId}`))}
                  className="flex flex-col px-3 py-2 mt-1 rounded-md cursor-pointer aria-selected:bg-bg-inactive text-sm text-text-base"
                >
                  <div className="flex items-center justify-between w-full">
                    <div className="flex items-center">
                      <FileText className="w-4 h-4 mr-3 text-text-muted shrink-0" />
                      <span className="font-medium truncate">{hit.title}</span>
                    </div>
                    {hit.matchedBy.includes('keyword') && hit.matchedBy.includes('semantic') && (
                      <span className="text-[10px] bg-accent/10 text-accent px-1.5 py-0.5 rounded ml-2 shrink-0">
                        keyword + semantic
                      </span>
                    )}
                  </div>
                  <Snippet html={hit.snippet} />
                </Command.Item>
              ))}
            </Command.Group>
          )}
        </Command.List>

        <div className="border-t border-border-subtle p-3 flex justify-between items-center text-xs text-text-muted bg-bg-inactive/50">
          <div>
            <kbd className="font-sans font-semibold border border-border-subtle rounded px-1.5 py-0.5 bg-bg-surface mr-1">↑</kbd>
            <kbd className="font-sans font-semibold border border-border-subtle rounded px-1.5 py-0.5 bg-bg-surface mr-2">↓</kbd>
            to navigate
            <kbd className="font-sans font-semibold border border-border-subtle rounded px-1.5 py-0.5 bg-bg-surface mx-2">↵</kbd>
            to select
            <kbd className="font-sans font-semibold border border-border-subtle rounded px-1.5 py-0.5 bg-bg-surface mx-2">esc</kbd>
            to close
          </div>
          {data && !data.semanticEnabled && query && (
            <span className="opacity-70">keyword only</span>
          )}
        </div>
      </div>
    </Command.Dialog>
  );
}
