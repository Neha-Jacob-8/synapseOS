import { Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AppConfig, ConfigModule } from '../config/config.module';

/**
 * Structured logging with per-request correlation.
 *
 * Every log line carries a `requestId`, which is also returned in the RFC 7807
 * error envelope — so a user reporting "I got an error" hands over an ID that
 * pins the exact request. From Phase 4 this same ID propagates through the
 * outbox into worker jobs, which is how a transcription failure gets traced
 * back to the upload that caused it (§2.4, observability).
 */

const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'req.body.password',
  'req.body.currentPassword',
  'req.body.newPassword',
  'req.body.temporaryPassword',
  'req.body.refreshToken',
];

@Module({
  imports: [
    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        pinoHttp: {
          level: config.get('LOG_LEVEL'),

          // Pretty output locally; NDJSON in production for log shipping.
          transport: config.isProduction
            ? undefined
            : {
                target: 'pino-pretty',
                options: {
                  singleLine: true,
                  colorize: true,
                  translateTime: 'SYS:HH:MM:ss.l',
                  ignore: 'pid,hostname,req.headers,res.headers',
                },
              },

          // Credentials must never reach a log sink, in any environment.
          redact: { paths: REDACTED_PATHS, censor: '[redacted]' },

          genReqId: (req: IncomingMessage, res: ServerResponse) => {
            const existing = req.headers['x-request-id'];
            const id = (Array.isArray(existing) ? existing[0] : existing) ?? randomUUID();
            // Echo it back so the client can quote it in a bug report.
            res.setHeader('x-request-id', id);
            req.headers['x-request-id'] = id;
            return id;
          },

          customProps: (req: IncomingMessage) => ({
            requestId: req.headers['x-request-id'],
          }),

          // Health checks would otherwise dominate the log volume.
          autoLogging: {
            ignore: (req: IncomingMessage) =>
              req.url === '/health' || req.url === '/health/ready',
          },

          customLogLevel: (_req, res, err) => {
            if (err || res.statusCode >= 500) return 'error';
            if (res.statusCode >= 400) return 'warn';
            return 'info';
          },
        },
      }),
    }),
  ],
  exports: [LoggerModule],
})
export class LoggingModule {}
