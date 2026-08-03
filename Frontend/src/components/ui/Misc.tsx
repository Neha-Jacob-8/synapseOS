import React from 'react';
import { cn } from '../../lib/utils';

export function Card({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div className={cn("rounded-lg border bg-bg-card text-text-primary shadow-sm", className)} {...props} />
  );
}

export interface BadgeProps {
  variant?: 'default' | 'success' | 'warning' | 'danger';
  className?: string;
  children?: React.ReactNode;
  title?: string;
}

export function Badge({ 
  variant = 'default',
  className,
  children,
  ...props
}: BadgeProps) {
  const variants = {
    default: 'bg-bg-secondary text-text-secondary',
    success: 'bg-color-success-bg text-color-success-text',
    warning: 'bg-color-warning-bg text-color-warning-text',
    danger: 'bg-color-danger-bg text-color-danger-text',
  };

  /**
   * `children` must be rendered explicitly.
   *
   * It is destructured out of the props above, so it is NOT part of `...props`
   * — and the element used to be self-closing, which meant every badge in the
   * app rendered as an empty span. Silent, too: no error, correct size and
   * colour, just no text. It blanked the account status column, the audit
   * action labels, and the "Coming soon" markers that are the only thing
   * telling users the dashboard modules are deliberately disabled rather than
   * broken.
   */
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
        variants[variant],
        className
      )}
      {...props}
    >
      {children}
    </span>
  );
}

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(
  ({ className, ...props }, ref) => (
    <select
      ref={ref}
      className={cn(
        "flex h-10 w-full rounded-md border border-color-border bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-color-accent focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
);
Select.displayName = 'Select';

export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("animate-pulse rounded-md bg-bg-secondary", className)}
      {...props}
    />
  );
}
