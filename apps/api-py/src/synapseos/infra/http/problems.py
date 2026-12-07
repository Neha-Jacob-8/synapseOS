"""Errors as RFC 7807 `application/problem+json`, in exactly the shape the
TypeScript API produced: { type, title, status, detail, code, instance,
requestId, errors? }. The frontend branches on `code`, so codes are part of the
contract and must not drift.
"""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from synapseos.infra.logging import get_logger
from synapseos.infra.request_context import current_request_id
from synapseos.kernel import DomainError, ErrorKind

PROBLEM_BASE_URI = "https://synapseos.internal/problems"

KIND_TO_STATUS: dict[ErrorKind, int] = {
    ErrorKind.VALIDATION: 400,
    ErrorKind.UNAUTHORIZED: 401,
    ErrorKind.FORBIDDEN: 403,
    ErrorKind.NOT_FOUND: 404,
    ErrorKind.CONFLICT: 409,
    ErrorKind.PRECONDITION_FAILED: 412,
    ErrorKind.RATE_LIMITED: 429,
    ErrorKind.UNAVAILABLE: 503,
    ErrorKind.INTERNAL: 500,
}

_STATUS_TEXT = {
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    409: "Conflict",
    413: "Payload Too Large",
    415: "Unsupported Media Type",
    429: "Too Many Requests",
}

logger = get_logger("problems")


def _instance(request: Request) -> str:
    query = request.url.query
    return request.url.path + (f"?{query}" if query else "")


def problem(
    status: int,
    code: str,
    detail: str,
    instance: str,
    *,
    title: str | None = None,
    errors: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    body: dict[str, Any] = {
        "type": f"{PROBLEM_BASE_URI}/{code}",
        "title": title or detail,
        "status": status,
        "detail": detail,
        "code": code,
        "instance": instance,
        "requestId": current_request_id(),
    }
    if errors:
        body["errors"] = errors
    return JSONResponse(body, status_code=status, media_type="application/problem+json", headers=headers)


def problem_for(request: Request, exc: DomainError) -> JSONResponse:
    """The response for a domain error — for the few handlers that must add to
    an error response (clearing a cookie) rather than just raise."""
    status = KIND_TO_STATUS[exc.kind]
    if status >= 500:
        logger.error("domain_error", code=exc.code, path=request.url.path, exc_info=exc)
    headers = None
    if exc.kind is ErrorKind.RATE_LIMITED and "retryAfterSeconds" in exc.details:
        headers = {"Retry-After": str(exc.details["retryAfterSeconds"])}
    return problem(
        status, exc.code, exc.message, _instance(request), errors=exc.details or None, headers=headers
    )


def install_problem_handlers(app: FastAPI, *, expose_internal_errors: bool) -> None:
    @app.exception_handler(DomainError)
    async def domain_error(request: Request, exc: DomainError) -> JSONResponse:
        return problem_for(request, exc)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Same envelope as Nest's ValidationPipe: a list of human-readable messages.
        messages = [
            f"{'.'.join(str(part) for part in error['loc'][1:]) or 'body'}: {error['msg']}"
            for error in exc.errors()
        ]
        return problem(
            400, "http.400", "Request validation failed", _instance(request), errors={"validation": messages}
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else _STATUS_TEXT.get(exc.status_code, "Error")
        if exc.status_code == 404 and detail == "Not Found":
            detail = f"Cannot {request.method} {request.url.path}"
        return problem(
            exc.status_code,
            f"http.{exc.status_code}",
            detail,
            _instance(request),
            headers=dict(exc.headers) if exc.headers else None,
        )

    @app.exception_handler(Exception)
    async def unexpected(request: Request, exc: Exception) -> JSONResponse:
        logger.error("unhandled_error", path=request.url.path, exc_info=exc)
        detail = str(exc) if expose_internal_errors else "An unexpected error occurred"
        return problem(500, "internal.unexpected", detail, _instance(request), title="Internal Server Error")
