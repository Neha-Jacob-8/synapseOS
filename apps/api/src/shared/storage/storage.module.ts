import { Global, Module } from '@nestjs/common';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { AppConfig, ConfigModule } from '../config/config.module';
import { AudioStorage, FileStorage } from '../kernel';

/**
 * Fifteen minutes. Long enough for a slow upload on a bad connection, short
 * enough that a URL leaked into a log or a chat message is useless by the time
 * anyone finds it.
 */
const DEFAULT_EXPIRY_SECONDS = 15 * 60;

/**
 * One S3-compatible bucket.
 *
 * Bound to a single bucket at construction so no caller ever chooses one —
 * see `AudioStorage` in the kernel for why that matters.
 */
export class S3BucketStorage extends FileStorage {
  private readonly client: S3Client;

  constructor(
    config: AppConfig,
    private readonly bucket: string,
  ) {
    super();
    this.client = new S3Client({
      endpoint: config.get('STORAGE_ENDPOINT'),
      region: config.get('STORAGE_REGION'),
      credentials: {
        accessKeyId: config.get('STORAGE_ACCESS_KEY_ID'),
        secretAccessKey: config.get('STORAGE_SECRET_ACCESS_KEY'),
      },
      /**
       * Local S3 servers (RustFS) serve buckets as a path (`host/bucket/key`), not as a subdomain
       * (`bucket.host/key`). Real S3 does the opposite, which is why this is
       * configuration rather than a constant.
       */
      forcePathStyle: config.get('STORAGE_FORCE_PATH_STYLE'),
    });
  }

  async presignUpload(input: {
    key: string;
    contentType: string;
    contentLength: number;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresAt: Date }> {
    const expiresIn = input.expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS;

    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        ContentType: input.contentType,
        /**
         * Signed in, so the upload is rejected if the body is a different
         * size. Without it the size cap is advisory — a client could declare
         * 1 MB and send 5 GB, and the first the server would hear of it is the
         * storage bill.
         */
        ContentLength: input.contentLength,
      }),
      { expiresIn },
    );

    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  async presignDownload(input: {
    key: string;
    filename: string;
    expiresInSeconds?: number;
  }): Promise<{ url: string; expiresAt: Date }> {
    const expiresIn = input.expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS;

    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        /**
         * `attachment` rather than inline. A stored HTML or SVG file rendered
         * inline runs its own scripts on the storage origin, which is a stored
         * XSS with a same-origin foothold. Forcing a download makes uploaded
         * content inert. The quotes handle filenames containing commas.
         */
        ResponseContentDisposition: `attachment; filename="${input.filename.replace(/"/g, '')}"`,
      }),
      { expiresIn },
    );

    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000) };
  }

  async downloadToFile(key: string, destinationPath: string): Promise<void> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (response.Body === undefined) {
      throw new Error(`Object ${key} has no body`);
    }
    // Streamed, never buffered: the whole point of this method is objects
    // too large to hold in memory.
    await pipeline(response.Body as Readable, createWriteStream(destinationPath));
  }

  async download(key: string): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (response.Body === undefined) {
      throw new Error(`Object ${key} has no body`);
    }
    return Buffer.from(await response.Body.transformToByteArray());
  }

  async head(key: string): Promise<{ exists: boolean; sizeBytes: number; contentType?: string }> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        exists: true,
        sizeBytes: response.ContentLength ?? 0,
        ...(response.ContentType === undefined ? {} : { contentType: response.ContentType }),
      };
    } catch (error) {
      // A missing object is the normal answer while an upload is outstanding,
      // not an exceptional condition.
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 404) return { exists: false, sizeBytes: 0 };
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [
    {
      provide: FileStorage,
      useFactory: (config: AppConfig): FileStorage =>
        new S3BucketStorage(config, config.get('STORAGE_BUCKET_DOCUMENTS')),
      inject: [AppConfig],
    },
    {
      provide: AudioStorage,
      // AudioStorage adds no members, so the same adapter satisfies it.
      useFactory: (config: AppConfig): AudioStorage =>
        new S3BucketStorage(config, config.get('STORAGE_BUCKET_AUDIO')),
      inject: [AppConfig],
    },
  ],
  exports: [FileStorage, AudioStorage],
})
export class StorageModule {}
