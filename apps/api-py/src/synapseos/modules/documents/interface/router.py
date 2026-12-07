"""`/documents` — every route is workspace-scoped.

Upload is two steps: `POST /documents/upload-url` reserves the row and returns
a presigned URL, the browser PUTs the bytes straight to storage, and
`POST /documents/{id}/confirm` verifies the object landed and starts the
pipeline. The API never carries the file.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query, Request, Response, status
from pydantic import Field, StringConstraints

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import RequestBody, ResponseBody
from synapseos.kernel import DocumentId, ValidationError, is_uuid, iso
from synapseos.modules.documents.application.ports import DocumentQuery
from synapseos.modules.documents.application.use_cases import DocumentUseCases
from synapseos.modules.documents.domain import MAX_FILE_BYTES, Document, DocumentStatus, SupportedMimeType

router = APIRouter(prefix="/documents", tags=["documents"])


class RequestUploadDto(RequestBody):
    filename: Annotated[str, StringConstraints(min_length=1, max_length=400)] = Field(
        examples=["q3-handover.pdf"]
    )
    mimeType: SupportedMimeType = Field(
        description=(
            "Declared type. The server re-derives the real type by sniffing the bytes during extraction "
            "and fails the document if they disagree — this value only shapes the presigned URL."
        )
    )
    sizeBytes: int = Field(
        ge=1,
        le=MAX_FILE_BYTES,
        strict=True,
        description="Exact byte length. Signed into the upload URL, so the upload is rejected if it differs.",
    )


class UploadTicketResponse(ResponseBody):
    documentId: str = Field(json_schema_extra={"format": "uuid"})
    uploadUrl: str = Field(
        description=(
            "PUT the file here directly, with the same Content-Type and Content-Length. Do not send an "
            "Authorization header — the signature is the authorization."
        )
    )
    expiresAt: str = Field(json_schema_extra={"format": "date-time"})


class DocumentResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    ownerId: str = Field(json_schema_extra={"format": "uuid"})
    filename: str
    mimeType: str
    sizeBytes: int
    status: DocumentStatus = Field(
        description=(
            "Ingestion stage. AWAITING_UPLOAD until the bytes arrive, then EXTRACTING → SUMMARISING → "
            "READY. Poll while `isProcessing` is true."
        )
    )
    isProcessing: bool = Field(description="The pipeline still owes this document work.")
    failureReason: str | None = Field(
        description="Why the last stage failed, in language safe to show the user."
    )
    summary: str | None
    keyPoints: list[str] | None
    wordCount: int | None
    uploadedAt: str = Field(json_schema_extra={"format": "date-time"})
    readyAt: str | None = Field(json_schema_extra={"format": "date-time"})


class DocumentPageResponse(ResponseBody):
    items: list[DocumentResponse]
    total: int
    limit: int
    offset: int


class DownloadUrlResponse(ResponseBody):
    url: str = Field(description="Short-lived. Treat as a credential; do not log it.")
    expiresAt: str = Field(json_schema_extra={"format": "date-time"})


def document_response(document: Document) -> DocumentResponse:
    # `extractedText` is never returned: megabytes, shown nowhere.
    return DocumentResponse(
        id=document.id,
        ownerId=document.owner_id,
        filename=document.filename,
        mimeType=document.mime_type,
        sizeBytes=document.size_bytes,
        status=document.status,
        isProcessing=document.is_processing,
        failureReason=document.failure_reason,
        summary=document.summary,
        keyPoints=document.key_points,
        wordCount=document.word_count,
        uploadedAt=iso(document.uploaded_at),
        readyAt=iso(document.ready_at) if document.ready_at else None,
    )


def _document_id(value: str) -> DocumentId:
    if not is_uuid(value):
        raise ValidationError("documentId must be a UUID", "request.invalid_document_id")
    return DocumentId(value)


def _documents(request: Request) -> DocumentUseCases:
    return container_of(request).documents.use_cases


@router.post(
    "/upload-url",
    operation_id="Documents_upload",
    summary="Step 1 — reserve a document and get an upload URL",
    description=(
        "Creates the record in AWAITING_UPLOAD and returns a short-lived presigned PUT URL. Content-Type "
        "and Content-Length are signed in, so the upload must match what was declared here."
    ),
    status_code=status.HTTP_201_CREATED,
    responses={400: {"description": "Unsupported type, or the file exceeds the size limit."}},
)
@route_policy(workspace_scope=True)
async def upload(request: Request, scope: CurrentScope, body: RequestUploadDto) -> UploadTicketResponse:
    document, presigned = await _documents(request).request_upload(
        scope, filename=body.filename, mime_type=body.mimeType, size_bytes=body.sizeBytes
    )
    return UploadTicketResponse(
        documentId=document.id, uploadUrl=presigned.url, expiresAt=iso(presigned.expires_at)
    )


@router.post(
    "/{documentId}/confirm",
    operation_id="Documents_confirm",
    summary="Step 2 — confirm the upload and start processing",
    description=(
        "Verifies with the storage layer that the object exists and matches the declared size, then "
        "queues extraction. Poll the document until `isProcessing` is false."
    ),
    responses={409: {"description": "No file was uploaded, or it was already confirmed."}},
)
@route_policy(workspace_scope=True)
async def confirm(request: Request, scope: CurrentScope, documentId: str) -> DocumentResponse:
    return document_response(await _documents(request).confirm_upload(scope, _document_id(documentId)))


@router.get("", operation_id="Documents_list", summary="List documents")
@route_policy(workspace_scope=True)
async def list_documents(
    request: Request,
    scope: CurrentScope,
    status_: Annotated[list[DocumentStatus] | None, Query(alias="status")] = None,
    search: Annotated[
        str | None, Query(max_length=200, description="Keyword match on filename and summary.")
    ] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> DocumentPageResponse:
    page = await _documents(request).list(
        scope, DocumentQuery(limit=limit, offset=offset, status=status_, search=search)
    )
    return DocumentPageResponse(
        items=[document_response(d) for d in page.items], total=page.total, limit=limit, offset=offset
    )


@router.get(
    "/{documentId}",
    operation_id="Documents_get",
    summary="Fetch one document, including its summary once ready",
    responses={404: {"description": "No such document in this workspace."}},
)
@route_policy(workspace_scope=True)
async def get(request: Request, scope: CurrentScope, documentId: str) -> DocumentResponse:
    return document_response(await _documents(request).get(scope, _document_id(documentId)))


@router.get(
    "/{documentId}/download-url",
    operation_id="Documents_download",
    summary="Get a short-lived download URL",
    description=(
        "The scope check happens here, before the URL exists. Once issued the URL is itself the "
        "credential for that object, so it is short-lived and must not be logged or shared."
    ),
)
@route_policy(workspace_scope=True)
async def download(request: Request, scope: CurrentScope, documentId: str) -> DownloadUrlResponse:
    link = await _documents(request).download(scope, _document_id(documentId))
    return DownloadUrlResponse(url=link.url, expiresAt=iso(link.expires_at))


@router.post(
    "/{documentId}/retry",
    operation_id="Documents_retry",
    summary="Re-run the failed stage",
    description=(
        "Resumes from the last durable point: a failed summary re-runs summarisation only, keeping the "
        "extracted text."
    ),
    responses={409: {"description": "The document has not failed."}},
)
@route_policy(workspace_scope=True)
async def retry(request: Request, scope: CurrentScope, documentId: str) -> DocumentResponse:
    return document_response(await _documents(request).retry(scope, _document_id(documentId)))


@router.delete(
    "/{documentId}",
    operation_id="Documents_remove",
    summary="Delete a document and its stored file",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
@route_policy(workspace_scope=True)
async def remove(request: Request, scope: CurrentScope, documentId: str) -> Response:
    await _documents(request).delete(scope, _document_id(documentId))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
