import { Global, Injectable, Module } from '@nestjs/common';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { AppConfig, ConfigModule } from '../config/config.module';
import { FileStorage } from '../kernel';

/**
 * Fifteen minutes. Long enough for a slow upload on a bad connection, short
 * enough that a URL leaked into a log or a chat message is useless by the time
 * anyone finds it.
 */
const DEFAULT_EXPIRY_SECONDS = 15 * 60;

@Injectable()
export class S3FileStorage extends FileStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: AppConfig) {
    super();
    this.bucket = config.get('STORAGE_BUCKET_DOCUMENTS');
    this.client = new S3Client({
      endpoint: config.get('STORAGE_ENDPOINT'),
      region: config.get('STORAGE_REGION'),
      credentials: {
        accessKeyId: config.get('STORAGE_ACCESS_KEY_ID'),
        secretAccessKey: config.get('STORAGE_SECRET_ACCESS_KEY'),
      },
      /**
       * MinIO serves buckets as a path (`host/bucket/key`), not as a subdomain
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
  providers: [{ provide: FileStorage, useClass: S3FileStorage }],
  exports: [FileStorage],
})
export class StorageModule {}
