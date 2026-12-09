import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { assistant } from '../api/endpoints';
import type { AppError } from '../api/client';
import { Lock } from 'lucide-react';

const PERIODS = [1, 7, 30, 90] as const;

const number = new Intl.NumberFormat();

/**
 * Admin view of assistant cost and routing health: counts only, no
 * conversation content (the endpoint sits with organisation settings, not
 * workspace access).
 */
export default function AssistantUsage() {
  const [days, setDays] = useState<(typeof PERIODS)[number]>(7);
  const { data, isLoading, error } = useQuery({
    queryKey: ['assistant', 'usage', days],
    queryFn: () => assistant.usage(days),
  });

  const totals = (data?.agents ?? []).reduce(
    (sum, agent) => ({
      prompt: sum.prompt + agent.promptTokens,
      completion: sum.completion + agent.completionTokens,
      cached: sum.cached + agent.cachedTokens,
    }),
    { prompt: 0, completion: 0, cached: 0 },
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-base">Assistant Usage</h1>
          <p className="text-sm text-text-muted mt-1">Tokens and runs per agent, and how often the orchestrator delegates.</p>
        </div>
        <div className="flex space-x-2" role="group" aria-label="Period">
          {PERIODS.map((period) => (
            <button
              key={period}
              onClick={() => setDays(period)}
              aria-pressed={days === period}
              className={`px-3 py-1.5 text-sm font-medium rounded-md whitespace-nowrap transition-colors ${
                days === period ? 'bg-text-base text-bg-base' : 'bg-bg-inactive text-text-muted hover:text-text-base'
              }`}
            >
              {period === 1 ? '24 hours' : `${period} days`}
            </button>
          ))}
        </div>
      </div>

      <div className="p-4 bg-bg-inactive rounded-lg border border-border-subtle flex items-start space-x-3 text-sm text-text-muted">
        <Lock className="w-5 h-5 text-text-base shrink-0" />
        <p>
          Counts only. No conversation content is shown here or available to administrators. A rising number of
          delegations per turn is the earliest sign that the orchestrator is routing questions badly.
        </p>
      </div>

      {error ? (
        <div className="p-8 text-center text-status-destructive bg-bg-surface border border-border-subtle rounded-lg">
          {(error as AppError).detail ?? error.message}
        </div>
      ) : isLoading || !data ? (
        <div className="p-8 text-center text-text-muted bg-bg-surface border border-border-subtle rounded-lg">Loading usage…</div>
      ) : (
        <>
          <p className="text-sm text-text-base">
            <span className="font-semibold tabular-nums">{number.format(data.turns)}</span> turns answered,{' '}
            <span className="font-semibold tabular-nums">{data.averageDelegationsPerTurn.toFixed(2)}</span> delegations per turn,{' '}
            <span className="font-semibold tabular-nums">{number.format(totals.prompt + totals.completion)}</span> tokens
            {totals.prompt > 0 && (
              <> ({Math.round((totals.cached / totals.prompt) * 100)}% of prompt tokens from cache)</>
            )}.
          </p>
          <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
            {data.agents.length === 0 ? (
              <div className="p-12 text-center text-text-muted">No assistant activity in this period.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm whitespace-nowrap">
                  <thead className="bg-bg-inactive text-text-muted border-b border-border-subtle uppercase text-[10px] tracking-wider font-semibold">
                    <tr>
                      <th className="px-6 py-3">Agent</th>
                      <th className="px-6 py-3 text-right">Runs</th>
                      <th className="px-6 py-3 text-right">Failures</th>
                      <th className="px-6 py-3 text-right">Prompt tokens</th>
                      <th className="px-6 py-3 text-right">Cached</th>
                      <th className="px-6 py-3 text-right">Completion tokens</th>
                      <th className="px-6 py-3 text-right">Avg. duration</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {data.agents.map((agent) => (
                      <tr key={agent.agent} className="hover:bg-bg-inactive/50 transition-colors">
                        <td className="px-6 py-4 font-medium capitalize">{agent.agent}</td>
                        <td className="px-6 py-4 text-right tabular-nums">{number.format(agent.runs)}</td>
                        <td className={`px-6 py-4 text-right tabular-nums ${agent.failures > 0 ? 'text-status-destructive' : 'text-text-muted'}`}>
                          {number.format(agent.failures)}
                        </td>
                        <td className="px-6 py-4 text-right tabular-nums">{number.format(agent.promptTokens)}</td>
                        <td className="px-6 py-4 text-right tabular-nums text-text-muted">{number.format(agent.cachedTokens)}</td>
                        <td className="px-6 py-4 text-right tabular-nums">{number.format(agent.completionTokens)}</td>
                        <td className="px-6 py-4 text-right tabular-nums text-text-muted">
                          {(agent.averageDurationMs / 1000).toFixed(1)} s
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
