import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { search } from '../api/endpoints';
import { SearchHitResponse } from '../api/types';
import { Input } from '../components/ui/Input';
import { useDebounce } from '../lib/hooks';
import { Search as SearchIcon, CheckSquare, FileText, Loader2 } from 'lucide-react';

// Reusing Snippet from CommandPalette
function Snippet({ html }: { html: string }) {
  const parts = html.split(/(<mark>|<\/mark>)/);
  let isMark = false;

  return (
    <p className="text-sm text-text-muted mt-2 leading-relaxed">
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
          <mark key={i} className="bg-accent/20 text-accent font-medium rounded-sm px-1 py-0.5">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        );
      })}
    </p>
  );
}

type SearchType = 'ALL' | 'TASK' | 'DOCUMENT';

export default function SearchPage() {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const debouncedQuery = useDebounce(query, 300);
  const [typeFilter, setTypeFilter] = useState<SearchType>('ALL');

  const { data, isLoading } = useQuery({
    queryKey: ['search_page', debouncedQuery, typeFilter],
    queryFn: () => search.query({ 
      q: debouncedQuery,
      type: typeFilter === 'ALL' ? undefined : [typeFilter]
    }),
    enabled: debouncedQuery.length > 0,
  });

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-text-base">Search</h1>
        <p className="text-sm text-text-muted mt-1">Find tasks and documents across your workspace.</p>
      </div>

      <div className="flex flex-col sm:flex-row gap-4 items-center bg-bg-surface p-4 rounded-lg border border-border-subtle">
        <div className="relative flex-1 w-full">
          <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-text-muted" />
          <Input 
            placeholder="Type to search..." 
            className="pl-10 h-12 text-lg"
            value={query}
            onChange={e => setQuery(e.target.value)}
            autoFocus
          />
        </div>
      </div>

      {query && (
        <div className="flex items-center space-x-2 border-b border-border-subtle pb-4">
          {(['ALL', 'TASK', 'DOCUMENT'] as const).map(type => (
            <button
              key={type}
              onClick={() => setTypeFilter(type)}
              className={`px-4 py-2 text-sm font-medium rounded-md transition-colors ${
                typeFilter === type 
                  ? 'bg-text-base text-bg-base' 
                  : 'bg-bg-inactive text-text-muted hover:text-text-base'
              }`}
            >
              {type === 'ALL' ? 'All Results' : type + 'S'}
            </button>
          ))}
          
          <div className="ml-auto text-sm text-text-muted">
            {data ? `${data.hits.length} result${data.hits.length === 1 ? '' : 's'}` : ''}
          </div>
        </div>
      )}

      <div>
        {!query ? (
          <div className="py-20 text-center text-text-muted flex flex-col items-center">
            <SearchIcon className="w-12 h-12 mb-4 opacity-20" />
            <p className="text-lg">What are you looking for?</p>
            <p className="text-sm mt-2 max-w-sm">Search supports exact phrases in quotes, and natural language queries.</p>
          </div>
        ) : isLoading ? (
          <div className="py-20 flex justify-center">
            <Loader2 className="w-8 h-8 animate-spin text-text-muted" />
          </div>
        ) : data?.hits.length === 0 ? (
          <div className="py-20 text-center text-text-muted">
            <SearchIcon className="w-12 h-12 mb-4 opacity-20 mx-auto" />
            <p className="text-lg">No matches found for "{query}"</p>
            {!data.semanticEnabled && (
              <p className="text-sm mt-2 max-w-sm mx-auto text-amber-600/80 dark:text-amber-400/80">
                Semantic search is currently disabled. Try using different keywords or exact wording.
              </p>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {data?.hits.map((hit: SearchHitResponse) => (
              <div 
                key={hit.entityId}
                onClick={() => navigate(hit.entityType === 'TASK' ? '/tasks' : `/documents/${hit.entityId}`)}
                className="bg-bg-surface border border-border-subtle rounded-lg p-5 hover:border-accent cursor-pointer transition-colors"
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center text-sm font-medium text-text-muted">
                    {hit.entityType === 'TASK' ? (
                      <><CheckSquare className="w-4 h-4 mr-2" /> Task</>
                    ) : (
                      <><FileText className="w-4 h-4 mr-2" /> Document</>
                    )}
                  </div>
                  {hit.matchedBy.includes('keyword') && hit.matchedBy.includes('semantic') && (
                    <span className="text-[10px] bg-accent/10 text-accent px-2 py-0.5 rounded font-medium">
                      keyword + semantic
                    </span>
                  )}
                </div>
                <h3 className="text-lg font-semibold text-text-base mb-2">{hit.title}</h3>
                <Snippet html={hit.snippet} />
              </div>
            ))}
            
            {data && !data.semanticEnabled && (
              <div className="text-center text-xs text-text-muted py-4 opacity-70">
                Results provided by keyword search only.
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
