import React, { useState, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { documents } from '../api/endpoints';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Badge } from '../components/ui/Badge';
import { Search, Upload, FileText, Clock, AlertCircle } from 'lucide-react';
import { useDebounce } from '../lib/hooks';
import { format } from 'date-fns';

export default function Documents() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebounce(searchQuery, 300);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    queryKey: ['documents', 'list', debouncedSearch],
    queryFn: () => documents.list({ search: debouncedSearch || undefined, limit: 100 }),
  });

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setProgress(0);
    setUploadError(null);

    try {
      // 1. Get upload URL
      const ticket = await documents.uploadUrl({
        filename: file.name,
        mimeType: file.type as any,
        sizeBytes: file.size,
      });

      // 2. Upload file directly
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', ticket.uploadUrl);
        xhr.setRequestHeader('Content-Type', file.type);
        
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) {
            setProgress(Math.round((event.loaded / event.total) * 100));
          }
        };

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else {
            reject(new Error(`Upload failed with status ${xhr.status}`));
          }
        };

        xhr.onerror = () => reject(new Error('Network error during upload'));
        xhr.send(file);
      });

      // 3. Confirm
      await documents.confirm(ticket.documentId);
      
      queryClient.invalidateQueries({ queryKey: ['documents'] });
      // Redirect to detail page
      navigate(`/documents/${ticket.documentId}`);

    } catch (err: any) {
      setUploadError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-base">Documents</h1>
          <p className="text-sm text-text-muted mt-1">Upload and manage workspace knowledge.</p>
        </div>
        
        <div className="flex flex-col items-end">
          <input 
            type="file" 
            ref={fileInputRef} 
            onChange={handleFileChange} 
            className="hidden"
            accept=".pdf,.docx,.txt,.md"
          />
          <Button 
            onClick={() => fileInputRef.current?.click()} 
            disabled={uploading}
            className="shrink-0"
          >
            {uploading ? (
              <span className="flex items-center">
                <Clock className="w-4 h-4 mr-2 animate-spin" />
                {progress}%
              </span>
            ) : (
              <span className="flex items-center">
                <Upload className="w-4 h-4 mr-2" />
                Upload Document
              </span>
            )}
          </Button>
          {uploadError && <p className="text-xs text-status-destructive mt-2">{uploadError}</p>}
        </div>
      </div>

      <div className="bg-bg-surface p-4 rounded-lg border border-border-subtle relative max-w-md">
        <Search className="absolute left-7 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
        <Input 
          placeholder="Search documents..." 
          className="pl-9"
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {data?.items.map(doc => (
          <div 
            key={doc.id}
            onClick={() => navigate(`/documents/${doc.id}`)}
            className="bg-bg-surface border border-border-subtle rounded-xl p-5 hover:border-accent cursor-pointer transition-colors flex flex-col"
          >
            <div className="flex items-start justify-between mb-4">
              <div className="p-2 bg-bg-inactive rounded-lg">
                <FileText className="w-6 h-6 text-text-muted" />
              </div>
              <Badge variant={
                doc.status === 'READY' ? 'success' :
                doc.status === 'FAILED_EXTRACTION' || doc.status === 'FAILED_SUMMARY' ? 'destructive' :
                'pending'
              }>
                {doc.status.replace('_', ' ')}
              </Badge>
            </div>
            <h3 className="font-semibold text-text-base truncate" title={doc.filename}>{doc.filename}</h3>
            <p className="text-sm text-text-muted mt-1">
              {(doc.sizeBytes / 1024 / 1024).toFixed(2)} MB • {format(new Date(doc.uploadedAt), 'MMM d')}
            </p>
            
            {doc.isProcessing && (
              <div className="mt-4 pt-4 border-t border-border-subtle flex items-center text-sm text-text-muted">
                <Clock className="w-4 h-4 mr-2 animate-spin" />
                Processing...
              </div>
            )}
            {doc.failureReason && (
              <div className="mt-4 pt-4 border-t border-border-subtle flex items-start text-sm text-status-destructive">
                <AlertCircle className="w-4 h-4 mr-2 shrink-0 mt-0.5" />
                <span className="line-clamp-2" title={doc.failureReason}>{doc.failureReason}</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
