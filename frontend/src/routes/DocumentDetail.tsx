import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { documents } from '../api/endpoints';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/Card';
import { FileText, Download, Trash2, ArrowLeft, Clock, AlertCircle, RefreshCw, CheckCircle2 } from 'lucide-react';
import { format } from 'date-fns';

export default function DocumentDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: doc, isLoading } = useQuery({
    queryKey: ['documents', id],
    queryFn: () => documents.get(id!),
    enabled: !!id,
    refetchInterval: (query) => {
      // Poll every 2s while processing
      return query.state.data?.isProcessing ? 2000 : false;
    }
  });

  const downloadMutation = useMutation({
    mutationFn: () => documents.downloadUrl(id!),
    onSuccess: (res) => {
      window.location.href = res.url;
    }
  });

  const retryMutation = useMutation({
    mutationFn: () => documents.retry(id!),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['documents', id] });
    }
  });

  const deleteMutation = useMutation({
    mutationFn: () => documents.remove(id!),
    onSuccess: () => {
      navigate('/documents');
      queryClient.invalidateQueries({ queryKey: ['documents'] });
    }
  });

  if (isLoading) {
    return <div className="p-8 text-center text-text-muted">Loading document...</div>;
  }

  if (!doc) {
    return <div className="p-8 text-center text-text-muted">Document not found</div>;
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <button 
        onClick={() => navigate('/documents')}
        className="flex items-center text-sm text-text-muted hover:text-text-base mb-6"
      >
        <ArrowLeft className="w-4 h-4 mr-1" />
        Back to documents
      </button>

      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div className="flex items-center">
          <div className="p-3 bg-bg-inactive rounded-xl mr-4">
            <FileText className="w-8 h-8 text-text-muted" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-text-base">{doc.filename}</h1>
            <div className="flex items-center space-x-4 mt-1 text-sm text-text-muted">
              <span>{(doc.sizeBytes / 1024 / 1024).toFixed(2)} MB</span>
              <span>•</span>
              <span>Uploaded {format(new Date(doc.uploadedAt), 'MMM d, yyyy')}</span>
              {doc.wordCount && (
                <>
                  <span>•</span>
                  <span>{doc.wordCount} words</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center space-x-2">
          <Button 
            variant="secondary" 
            onClick={() => downloadMutation.mutate()}
            disabled={downloadMutation.isPending}
          >
            <Download className="w-4 h-4 mr-2" />
            Download
          </Button>
          <Button 
            variant="destructive" 
            onClick={() => {
              if (window.confirm('Delete this document?')) {
                deleteMutation.mutate();
              }
            }}
          >
            <Trash2 className="w-4 h-4" />
          </Button>
        </div>
      </div>

      <div className="mt-8">
        {doc.isProcessing ? (
          <Card className="border-dashed border-2 bg-bg-inactive/30">
            <CardContent className="p-12 text-center flex flex-col items-center">
              <Clock className="w-12 h-12 text-accent animate-spin mb-4" />
              <h3 className="text-lg font-medium">Processing Document</h3>
              <p className="text-text-muted mt-2">
                {doc.status === 'EXTRACTING' && 'Extracting text...'}
                {doc.status === 'SUMMARISING' && 'Summarising content...'}
                {doc.status === 'AWAITING_UPLOAD' && 'Waiting for upload...'}
              </p>
            </CardContent>
          </Card>
        ) : doc.failureReason ? (
          <Card className="border-status-destructive bg-status-destructive/5">
            <CardContent className="p-8 text-center flex flex-col items-center">
              <AlertCircle className="w-12 h-12 text-status-destructive mb-4" />
              <h3 className="text-lg font-medium text-status-destructive">Processing Failed</h3>
              <p className="text-text-muted mt-2 max-w-md">{doc.failureReason}</p>
              <Button 
                onClick={() => retryMutation.mutate()} 
                disabled={retryMutation.isPending}
                className="mt-6"
              >
                <RefreshCw className={`w-4 h-4 mr-2 ${retryMutation.isPending ? 'animate-spin' : ''}`} />
                Retry Processing
              </Button>
            </CardContent>
          </Card>
        ) : doc.status === 'READY' ? (
          <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
            {doc.keyPoints && doc.keyPoints.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center text-lg">
                    <CheckCircle2 className="w-5 h-5 mr-2 text-status-success" />
                    Key Points
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="space-y-3">
                    {doc.keyPoints.map((point, i) => (
                      <li key={i} className="flex items-start">
                        <span className="w-6 h-6 rounded-full bg-bg-inactive text-xs flex items-center justify-center mr-3 shrink-0 mt-0.5">
                          {i + 1}
                        </span>
                        <span className="text-text-base leading-relaxed">{point}</span>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            {doc.summary && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-lg">Summary</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-text-base leading-relaxed whitespace-pre-wrap">
                    {doc.summary}
                  </p>
                </CardContent>
              </Card>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
