import React, { useState } from 'react';
import { Modal } from '../../components/ui/Modal';
import { Button } from '../../components/ui/Button';
import { Check, Copy, AlertTriangle } from 'lucide-react';
import { formatDate } from '../../lib/utils';
import { formatDistanceToNow } from 'date-fns';

export function TempPasswordDialog({ 
  isOpen, 
  onClose, 
  password, 
  expiresAt 
}: { 
  isOpen: boolean; 
  onClose: () => void; 
  password?: string;
  expiresAt?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (password) {
      await navigator.clipboard.writeText(password);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  if (!isOpen || !password || !expiresAt) return null;

  return (
    <Modal 
      isOpen={isOpen} 
      onClose={onClose} 
      title="Temporary Credential" 
      preventDismiss={true}
    >
      <div className="space-y-6 pb-2">
        <div className="bg-color-warning-bg border border-color-warning-text/20 p-4 rounded-md flex gap-3 text-color-warning-text text-sm">
          <AlertTriangle className="shrink-0 mt-0.5" size={16} />
          <p>
            <strong>This password will never be shown again.</strong> Save it securely and deliver it to the user out of band (e.g. verbally or via secure one-time link). Never paste this into a chat.
          </p>
        </div>

        <div>
          <label className="block text-sm font-medium mb-2">Temporary Password</label>
          <div className="flex items-center gap-2">
            <code className="flex-1 block w-full p-4 bg-bg-secondary rounded-md text-center text-xl font-mono tracking-widest border selection:bg-color-accent/20">
              {password}
            </code>
            <Button 
              type="button" 
              variant="secondary" 
              className="h-16 w-16 shrink-0" 
              onClick={handleCopy}
              aria-label="Copy password"
            >
              {copied ? <Check className="text-color-success-text" /> : <Copy />}
            </Button>
          </div>
        </div>

        <div className="text-sm text-text-secondary">
          Expires {formatDistanceToNow(new Date(expiresAt), { addSuffix: true })} ({formatDate(expiresAt)}).
        </div>

        <div className="pt-4 border-t flex justify-end">
          <Button onClick={onClose} variant="primary">
            I've saved this password
          </Button>
        </div>
      </div>
    </Modal>
  );
}
