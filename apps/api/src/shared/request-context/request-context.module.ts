import { Global, Injectable, Module, type MiddlewareConsumer, type NestMiddleware, type NestModule } from '@nestjs/common';
import { AsyncLocalStorage, } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface RequestContext {
  readonly correlationId: string;
}

/**
 * Ambient per-request data, via AsyncLocalStorage.
 *
 * The alternative is threading a correlation id through every use case
 * signature down to the audit writer — a parameter that appears in dozens of
 * functions and is used by one. ALS keeps it out of the domain entirely.
 *
 * Strictly for CROSS-CUTTING context: things that identify the request, never
 * things that authorize it. The authenticated actor and `WorkspaceScope` are
 * passed explicitly and always will be — an ambient security context is
 * exactly the pattern that makes "who is this call acting as?" unanswerable by
 * reading the code (§3.1).
 */
@Injectable()
export class RequestContextService {
  private readonly storage = new AsyncLocalStorage<RequestContext>();

  run<T>(context: RequestContext, callback: () => T): T {
    return this.storage.run(context, callback);
  }

  /** Undefined outside a request — background jobs and tests have no context. */
  get correlationId(): string | undefined {
    return this.storage.getStore()?.correlationId;
  }
}

@Injectable()
class RequestContextMiddleware implements NestMiddleware {
  constructor(private readonly context: RequestContextService) {}

  use(request: Request, _response: Response, next: NextFunction): void {
    /**
     * Shared with pino's `genReqId`, which reads and writes the same header.
     * Whichever middleware runs first mints the id and the other reuses it, so
     * an audit entry and its log lines always carry the same value — without
     * this depending on module registration order, which is exactly the kind
     * of coupling that breaks silently.
     */
    const header = request.headers['x-request-id'];
    const existing = Array.isArray(header) ? header[0] : header;
    const correlationId = existing !== undefined && existing !== '' ? existing : randomUUID();
    request.headers['x-request-id'] = correlationId;

    this.context.run({ correlationId }, () => {
      next();
    });
  }
}

@Global()
@Module({
  providers: [RequestContextService, RequestContextMiddleware],
  exports: [RequestContextService],
})
export class RequestContextModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
