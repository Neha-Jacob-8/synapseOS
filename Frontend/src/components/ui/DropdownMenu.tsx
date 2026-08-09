import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/utils';

export function DropdownMenu({ children }: { children: React.ReactNode }) {
  return <div className="relative inline-block text-left">{children}</div>;
}

export function DropdownMenuTrigger({
  onClick,
  children,
  label = 'Open menu',
}: {
  onClick?: () => void;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center justify-center rounded-md p-2 text-text-secondary hover:bg-bg-secondary hover:text-text-primary focus:outline-none focus:ring-2 focus:ring-accent"
      aria-haspopup="menu"
      aria-label={label}
      data-dropdown-trigger
    >
      {children}
    </button>
  );
}

/**
 * Rendered into a PORTAL on document.body, positioned with `fixed`.
 *
 * It used to be an `absolute` child of the table cell, which meant it was
 * invisible: `<Table>` wraps its rows in `overflow-auto`, and an ancestor with
 * a non-visible overflow CLIPS absolutely-positioned descendants. `z-index`
 * cannot rescue it — clipping happens before stacking is considered.
 *
 * The symptom was that every row action (Reset password, Deactivate, Activate)
 * silently did nothing: the menu really was open, just painted outside the
 * scroll container and unreachable. The server log showed the consequence
 * plainly — not one of those requests was ever made.
 *
 * A portal escapes the clipping ancestor entirely, which is why it is the
 * standard fix for menus inside scrollable tables.
 */
export function DropdownMenuContent({
  isOpen,
  onClose,
  children,
}: {
  isOpen: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);

  // Position before paint, so the menu never appears at 0,0 for a frame.
  useLayoutEffect(() => {
    if (!isOpen || !anchorRef.current) return;

    const update = () => {
      const trigger = anchorRef.current?.parentElement?.querySelector('[data-dropdown-trigger]');
      const rect = (trigger ?? anchorRef.current)?.getBoundingClientRect();
      if (!rect) return;
      setPosition({
        top: rect.bottom + 4,
        right: Math.max(8, window.innerWidth - rect.right),
      });
    };

    update();
    // A fixed element does not travel with a scrolling ancestor, so recompute.
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      // Ignore the trigger: its own onClick toggles, and closing here first
      // would make the menu reopen on every click instead of closing.
      if ((target as Element).closest?.('[data-dropdown-trigger]')) return;
      onClose();
    };

    document.addEventListener('keydown', handleEscape);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('keydown', handleEscape);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, onClose]);

  // The anchor stays in the tree so we can measure the trigger next to it.
  if (!isOpen) return <span ref={anchorRef} hidden />;

  return (
    <>
      <span ref={anchorRef} hidden />
      {position &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: 'fixed', top: position.top, right: position.right }}
            className="z-50 w-48 origin-top-right rounded-md border bg-bg-card shadow-lg ring-1 ring-black/5 focus:outline-none dark:ring-white/10"
            role="menu"
            aria-orientation="vertical"
          >
            <div className="py-1" role="none">
              {children}
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

export function DropdownMenuItem({
  onClick,
  children,
  isDestructive,
}: Omit<React.ComponentProps<'button'>, 'onClick'> & {
  onClick: () => void;
  isDestructive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'block w-full px-4 py-2 text-left text-sm transition-colors',
        isDestructive
          ? 'text-danger-text hover:bg-danger-bg/50'
          : 'text-text-primary hover:bg-bg-secondary'
      )}
      role="menuitem"
    >
      {children}
    </button>
  );
}
