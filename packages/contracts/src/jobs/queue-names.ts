/**
 * Queue names are a cross-process contract: the API enqueues, workers consume.
 * A typo here fails silently (job sits in a queue nobody reads), so they are
 * centralised rather than written as string literals at call sites.
 */
export const QUEUE_NAMES = {
  MEETING_PROCESSING: 'meeting-processing',
  DOCUMENT_INGESTION: 'document-ingestion',
  SEARCH_INDEXING: 'search-indexing',
  /** Keeps each user's dashboard read model current (Phase 9). */
  DASHBOARD_PROJECTION: 'dashboard-projection',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];
