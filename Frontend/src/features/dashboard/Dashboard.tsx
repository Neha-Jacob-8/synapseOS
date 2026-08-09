import React from 'react';
import { Link } from 'react-router-dom';
import { Card, Badge } from '../../components/ui/Misc';
import { useAuth } from '../../auth/AuthProvider';
import { CheckSquare, FileText, Video, Search, Sparkles } from 'lucide-react';

export function Dashboard() {
  const { user } = useAuth();
  
  /** Shipped and reachable. Listed first, so the working product leads. */
  const available = [
    { id: 'tasks', name: 'Tasks', icon: CheckSquare, desc: 'Track and manage your work', to: '/tasks' },
  ];

  /**
   * NOT broken — these have no API yet. Documents land in Phase 4, search in 5,
   * meetings in 6, the assistant in 7-8. Shown so the shell's shape is right
   * from the start, each naming its own phase so "why can't I click this?" has
   * a visible answer rather than looking like a bug.
   */
  const modules = [
    { id: 'docs', name: 'Documents', icon: FileText, desc: 'Collaborative knowledge base', phase: 4 },
    { id: 'search', name: 'Search', icon: Search, desc: 'Enterprise-wide global search', phase: 5 },
    { id: 'meetings', name: 'Meetings', icon: Video, desc: 'Schedule and join video calls', phase: 6 },
    { id: 'assistant', name: 'AI Assistant', icon: Sparkles, desc: 'Your smart workspace companion', phase: 7 },
  ];

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Good to see you, {user?.displayName?.split(' ')[0]}</h1>
        <p className="text-text-secondary mt-1">Here is what is happening in your workspace today.</p>
      </div>
      
      <section aria-labelledby="available-heading" className="space-y-3">
        <h2 id="available-heading" className="text-sm font-medium text-text-secondary">
          Your workspace
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {available.map((m) => (
            <Link
              key={m.id}
              to={m.to}
              className="rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Card className="p-5 flex flex-col items-start gap-4 h-full transition-colors hover:border-accent">
                <div className="rounded-md bg-bg-secondary p-2 text-text-primary">
                  <m.icon size={20} />
                </div>
                <div>
                  <h3 className="font-semibold">{m.name}</h3>
                  <p className="text-sm text-text-secondary mt-1">{m.desc}</p>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      </section>

      <section aria-labelledby="modules-heading" className="space-y-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="modules-heading" className="text-sm font-medium text-text-secondary">
            Workspace modules
          </h2>
          <p className="text-sm text-text-muted">Not yet available — these arrive in later phases.</p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {modules.map((m) => (
            <Card
              key={m.id}
              // `aria-disabled` rather than pointer-events tricks: it tells a
              // screen reader what the dimming tells everyone else.
              aria-disabled="true"
              title={`${m.name} is not built yet — arrives in Phase ${m.phase}`}
              className="p-5 flex flex-col items-start gap-4 relative select-none opacity-60 cursor-not-allowed border-dashed"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <div className="rounded-md bg-bg-secondary p-2 text-text-secondary">
                  <m.icon size={20} />
                </div>
                <Badge variant="default" className="text-[10px] whitespace-nowrap">
                  Phase {m.phase}
                </Badge>
              </div>
              <div>
                <h3 className="font-semibold text-text-secondary">{m.name}</h3>
                <p className="text-sm text-text-muted mt-1">{m.desc}</p>
              </div>

              {/* Swallows clicks so nothing navigates to a route that does not exist. */}
              <div className="absolute inset-0 cursor-not-allowed" aria-hidden="true" />
            </Card>
          ))}
        </div>
      </section>
    </div>
  );
}
