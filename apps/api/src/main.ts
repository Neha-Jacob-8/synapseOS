import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType } from '@nestjs/common';
import { SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AppConfig } from './shared/config/config.module';
import { ProblemDetailsFilter } from './shared/http/problem-details.filter';
import { buildOpenApiDocument } from './openapi/openapi.config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    // Nest's own logger is buffered until pino takes over, so early boot
    // messages are not lost and are not double-formatted.
    bufferLogs: true,
  });

  const config = app.get(AppConfig);
  app.useLogger(app.get(Logger));

  app.setGlobalPrefix('api', { exclude: ['health', 'health/ready'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.use(
    helmet({
      // Swagger UI needs inline styles/scripts; the API itself serves no HTML.
      contentSecurityPolicy: config.isProduction ? undefined : false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  /**
   * CORS. The frontend is built in AI Studio and is therefore always a
   * different origin (§2.5).
   *
   * `credentials: true` is required for the refresh cookie, and it is precisely
   * why the allowlist holds exact origins and never `*` — the two are mutually
   * exclusive per the CORS spec, and a wildcard here would silently break auth.
   */
  app.enableCors({
    origin: config.get('CORS_ALLOWED_ORIGINS'),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 86_400,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown properties
      forbidNonWhitelisted: true, // ...and reject requests that send them
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // Internal error detail is echoed in development only.
  app.useGlobalFilters(new ProblemDetailsFilter(!config.isProduction));

  app.enableShutdownHooks();

  // Interactive docs are a development convenience; the committed openapi.json
  // is the artifact that actually feeds AI Studio.
  if (!config.isProduction) {
    SwaggerModule.setup('api/docs', app, buildOpenApiDocument(app), {
      swaggerOptions: { persistAuthorization: true },
    });
  }

  const port = config.get('PORT');
  await app.listen(port, '0.0.0.0');

  const logger = app.get(Logger);
  logger.log(`SynapseOS API listening on http://localhost:${port}`);
  logger.log(`Liveness:  http://localhost:${port}/health`);
  logger.log(`Readiness: http://localhost:${port}/health/ready`);
  if (!config.isProduction) {
    logger.log(`API docs:  http://localhost:${port}/api/docs`);
  }
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to start SynapseOS API:', error);
  process.exit(1);
});
