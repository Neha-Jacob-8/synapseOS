/**
 * Object storage port.
 *
 * In the KERNEL, not `shared/storage`, for the same reason as `AuditTrail` and
 * `SubjectDirectory`: application layers depend on it, and `application/` may
 * not import shared infrastructure. The lint rules caught this — the port had
 * been sitting next to its S3 adapter, which made a pure interface look like
 * infrastructure and put the use cases in violation.
 *
 * Documents, meeting audio (Phase 6) and any future attachment all need it, so
 * no single module should own it either. The adapter stays in
 * `shared/storage`, where it belongs.
 *
 * The API never proxies file BYTES. Uploads go browser → object storage via a
 * presigned URL, and downloads come back the same way. Streaming a 50 MB PDF
 * through a Node process ties up an event loop and a connection for the whole
 * transfer, for no benefit — the storage layer is better at it and the
 * presigned URL carries the authorization.
 */
export abstract class FileStorage {
  /**
   * A short-lived URL the browser PUTs to directly.
   *
   * `contentType` and `contentLength` are baked into the signature, so a
   * client cannot upload something other than what it declared. Without that,
   * a presigned URL is an open write grant for the lifetime of the signature.
   */
  abstract presignUpload(input: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresAt: Date }>;

  /** A short-lived URL for reading. Used by the download endpoint's redirect. */
  abstract presignDownload(input: {
    key: string;
    filename: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresAt: Date }>;

  /**
   * Fetch the whole object into memory. Only for the extraction worker, which
   * genuinely needs the bytes — and only within the configured size cap, which
   * is what stops this being a way to exhaust the heap.
   */
  abstract download(key: string): Promise<Buffer>;

  /**
   * Stream the object to a local file.
   *
   * For objects too large to hold in memory — a meeting recording can be
   * hundreds of megabytes, and the transcoder reads from disk anyway.
   */
  abstract downloadToFile(key: string, destinationPath: string): Promise<void>;

  /** Confirms the client actually uploaded, and reports what arrived. */
  abstract head(key: string): Promise<{ exists: boolean; sizeBytes: number; contentType?: string }>;

  abstract delete(key: string): Promise<void>;
}

/**
 * The same port, bound to the meeting-audio bucket.
 *
 * A separate token rather than a `bucket` argument on every call: a use case
 * that can name a bucket can name the wrong one, and recordings — the most
 * sensitive content in the system — belong in a bucket whose access policy
 * and retention can be set independently of documents.
 */
export abstract class AudioStorage extends FileStorage {}
