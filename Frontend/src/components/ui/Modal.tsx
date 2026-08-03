import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from './Button';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  className?: string;
  preventDismiss?: boolean;
}

export function Modal({ isOpen, onClose, title, children, className, preventDismiss = false }: ModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  /**
   * The <dialog> stays mounted at all times; `showModal()`/`close()` control
   * visibility.
   *
   * The previous version returned null when closed, so React REMOVED an open
   * modal dialog from the DOM instead of closing it. A modal dialog puts the
   * document in the top layer and makes everything behind it inert — tearing
   * the element out without calling close() can leave that inert state behind,
   * at which point the page stops responding to clicks entirely and looks
   * completely broken with nothing in the console.
   *
   * It also meant `dialog.close()` was unreachable: by the time the effect ran
   * with isOpen=false, the ref had already been nulled.
   */
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen]);

  // Always close on unmount, so a route change mid-dialog cannot strand the
  // document in the top layer.
  useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    
    const handleCancel = (e: Event) => {
      if (preventDismiss) {
        e.preventDefault();
      } else {
        onClose();
      }
    };
    
    dialog.addEventListener('cancel', handleCancel);
    return () => dialog.removeEventListener('cancel', handleCancel);
  }, [preventDismiss, onClose]);

  return (
    <dialog
      ref={dialogRef}
      className={cn(
        "backdrop:bg-black/50 open:flex flex-col w-full max-w-md m-auto rounded-lg border bg-bg-card p-0 shadow-lg text-text-primary",
        className
      )}
      onClick={(e) => {
        if (!preventDismiss && e.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="flex items-center justify-between border-b p-4">
        <h2 className="text-lg font-semibold">{title}</h2>
        {!preventDismiss && (
          <button onClick={onClose} className="rounded-sm opacity-70 hover:opacity-100 transition-opacity">
            <X className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </button>
        )}
      </div>
      <div className="p-4 flex-1 overflow-y-auto">
        {children}
      </div>
    </dialog>
  );
}

export function ConfirmDialog({
  isOpen,
  onClose,
  onConfirm,
  title,
  description,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  isDestructive = false,
  isLoading = false
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  confirmText?: string;
  cancelText?: string;
  isDestructive?: boolean;
  isLoading?: boolean;
}) {
  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title}>
      <p className="text-sm text-text-secondary mb-6">{description}</p>
      <div className="flex justify-end gap-3">
        <Button variant="secondary" onClick={onClose} disabled={isLoading}>
          {cancelText}
        </Button>
        <Button 
          variant={isDestructive ? 'destructive' : 'primary'} 
          onClick={onConfirm} 
          isLoading={isLoading}
        >
          {confirmText}
        </Button>
      </div>
    </Modal>
  );
}
