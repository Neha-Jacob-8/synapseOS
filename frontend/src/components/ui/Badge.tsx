import * as React from "react";
import { cn } from "../../lib/cn";

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: 'default' | 'success' | 'pending' | 'destructive' | 'outline';
}

const Badge = React.forwardRef<HTMLDivElement, BadgeProps>(
  ({ className, variant = "default", children, ...props }, ref) => {
    return (
      <div
        ref={ref}
        className={cn(
          "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-accent focus:ring-offset-2",
          {
            "bg-bg-inactive text-text-base": variant === "default",
            "bg-status-success/10 text-status-success border border-status-success/20": variant === "success",
            "bg-status-pending/10 text-status-pending border border-status-pending/20": variant === "pending",
            "bg-status-destructive/10 text-status-destructive border border-status-destructive/20": variant === "destructive",
            "border border-border-subtle text-text-base": variant === "outline",
          },
          className
        )}
        {...props}
      >
        {children}
      </div>
    );
  }
);
Badge.displayName = "Badge";

export { Badge };
