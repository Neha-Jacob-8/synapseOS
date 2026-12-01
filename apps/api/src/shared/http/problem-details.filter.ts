import {
  type ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { DomainError, type ErrorKind } from '../kernel/errors';

/**
 * RFC 7807 `application/problem+json` error envelope.
 *
 * Because the frontend is built externally against `openapi.json` (§2.5), a
 * single stable error shape matters more than usual — the client is generated
 * from the contract and cannot be hand-patched around inconsistent responses.
 *
 * Shape:
 *   {
 *     "type":     "https://synapseos.internal/problems/task.not_found",
 *     "title":    "Task not found",
 *     "status":   404,
 *     "detail":   "Task not found",
 *     "code":     "task.not_found",     <- stable, machine-readable
 *     "instance": "/api/v1/tasks/abc",
 *     "requestId":"01JH...",            <- correlate with server logs
 *     "errors":   { ... }               <- optional field-level detail
 *   }
 */

const KIND_TO_STATUS: Record<ErrorKind, HttpStatus> = {
  VALIDATION: HttpStatus.BAD_REQUEST,
  UNAUTHORIZED: HttpStatus.UNAUTHORIZED,
  FORBIDDEN: HttpStatus.FORBIDDEN,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  CONFLICT: HttpStatus.CONFLICT,
  PRECONDITION_FAILED: HttpStatus.PRECONDITION_FAILED,
  RATE_LIMITED: HttpStatus.TOO_MANY_REQUESTS,
  UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE,
  INTERNAL: HttpStatus.INTERNAL_SERVER_ERROR,
};

const PROBLEM_BASE_URI = 'https://synapseos.internal/problems';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  instance: string;
  requestId: string | null;
  errors?: Record<string, unknown>;
}

@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  constructor(private readonly exposeInternalDetail: boolean) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const requestId = (request.headers['x-request-id'] as string | undefined) ?? null;
    const problem = this.toProblem(exception, request.url, requestId);

    // 5xx means we broke something — log with the stack. 4xx is expected traffic.
    if (problem.status >= 500) {
      this.logger.error(
        { err: exception, requestId, path: request.url },
        `Unhandled error: ${problem.detail}`,
      );
    } else {
      this.logger.debug({ requestId, path: request.url, code: problem.code }, problem.detail);
    }

    response
      .status(problem.status)
      .type('application/problem+json')
      .json(problem);
  }

  private toProblem(exception: unknown, instance: string, requestId: string | null): ProblemDetails {
    if (exception instanceof DomainError) {
      const status = KIND_TO_STATUS[exception.kind];
      return {
        type: `${PROBLEM_BASE_URI}/${exception.code}`,
        title: exception.message,
        status,
        detail: exception.message,
        code: exception.code,
        instance,
        requestId,
        ...(Object.keys(exception.details).length > 0
          ? { errors: exception.details as Record<string, unknown> }
          : {}),
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();

      // Nest's ValidationPipe returns { message: string[] , error, statusCode }.
      const validationMessages =
        typeof payload === 'object' && payload !== null && 'message' in payload
          ? (payload as { message: unknown }).message
          : undefined;

      const detail = Array.isArray(validationMessages)
        ? 'Request validation failed'
        : exception.message;

      return {
        type: `${PROBLEM_BASE_URI}/http.${status}`,
        title: detail,
        status,
        detail,
        code: `http.${status}`,
        instance,
        requestId,
        ...(Array.isArray(validationMessages)
          ? { errors: { validation: validationMessages } }
          : {}),
      };
    }

    // Unknown: never leak internals to the client in production.
    const detail =
      this.exposeInternalDetail && exception instanceof Error
        ? exception.message
        : 'An unexpected error occurred';

    return {
      type: `${PROBLEM_BASE_URI}/internal`,
      title: 'Internal Server Error',
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      detail,
      code: 'internal.unexpected',
      instance,
      requestId,
    };
  }
}
