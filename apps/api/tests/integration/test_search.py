"""Hybrid search against real Postgres — real tsvector, GIN and pgvector.

The index is populated through the `SearchIndex` port; what needs proving is
RETRIEVAL: that the scope predicate is inside both branches, and that ranking
behaves. Projection by the worker is covered at the end."""

from __future__ import annotations

import uuid
from collections.abc import Sequence

import pytest

from synapseos.kernel import AuthenticatedActor, UserId, WorkspaceScope, utc_now
from synapseos.modules.search.application.ports import IndexableEntity, RetrievalQuery, SearchIndex
from synapseos.modules.search.domain import SearchEntityType
from tests.harness import API, Account, Harness, Org, org


@pytest.fixture
async def people(harness: Harness) -> Org:
    return await org(harness, "search-")


@pytest.fixture
def index(harness: Harness) -> SearchIndex:
    return harness.container.search.index


async def put(
    index: SearchIndex,
    owner: Account,
    entity_type: SearchEntityType,
    title: str,
    content: str,
    entity_id: str = "",
) -> str:
    entity_id = entity_id or str(uuid.uuid4())
    await index.upsert(
        IndexableEntity(
            entity_type=entity_type,
            entity_id=entity_id,
            owner_id=owner.user_id,
            title=title,
            content=content,
            source_updated_at=utc_now(),
        )
    )
    return entity_id


async def search(harness: Harness, who: Account, **params: str | list[str]) -> dict:  # type: ignore[type-arg]
    response = await harness.http.get(f"{API}/search", token=who.token, params=params)  # type: ignore[arg-type]
    assert response.status_code == 200, response.text
    return response.json()  # type: ignore[no-any-return]


def titles(body: dict) -> list[str]:  # type: ignore[type-arg]
    return [h["title"] for h in body["hits"]]


# ── Keyword retrieval ─────────────────────────────────────────────────────


@pytest.fixture
async def keyword_corpus(index: SearchIndex, people: Org) -> None:
    await put(
        index,
        people.employee,
        "DOCUMENT",
        "Migration runbook",
        "Steps for migrating the production database.",
    )
    await put(index, people.employee, "TASK", "Review the budget", "Quarterly finance review for the team.")


@pytest.mark.usefixtures("keyword_corpus")
async def test_finds_a_document_by_a_word_in_its_body(harness: Harness, people: Org) -> None:
    body = await search(harness, people.employee, q="production")
    assert titles(body) == ["Migration runbook"]
    assert body["hits"][0]["matchedBy"] == ["keyword"]
    assert "<mark>" in body["hits"][0]["snippet"]


@pytest.mark.usefixtures("keyword_corpus")
async def test_stems_so_migrate_matches_migration(harness: Harness, people: Org) -> None:
    assert "Migration runbook" in titles(await search(harness, people.employee, q="migrate"))


@pytest.mark.usefixtures("keyword_corpus")
async def test_supports_exclusion_syntax(harness: Harness, people: Org) -> None:
    assert len((await search(harness, people.employee, q="review"))["hits"]) == 1
    assert (await search(harness, people.employee, q="review -budget"))["hits"] == []


@pytest.mark.usefixtures("keyword_corpus")
async def test_tolerates_malformed_query_syntax(harness: Harness, people: Org) -> None:
    await search(harness, people.employee, q='"unclosed AND ((')


@pytest.mark.usefixtures("keyword_corpus")
async def test_reports_that_semantic_retrieval_is_off_without_a_provider(
    harness: Harness, people: Org
) -> None:
    assert (await search(harness, people.employee, q="production"))["semanticEnabled"] is False


async def test_validates_the_query(harness: Harness, people: Org) -> None:
    for params in ({"q": ""}, {"q": "x" * 401}, {"q": "x", "type": "PERSON"}, {"q": "x", "limit": "51"}):
        response = await harness.http.get(f"{API}/search", token=people.employee.token, params=params)
        assert response.status_code == 400, params


# ── Type filtering ────────────────────────────────────────────────────────


@pytest.fixture
async def mixed_corpus(index: SearchIndex, people: Org) -> None:
    await put(index, people.employee, "DOCUMENT", "Handover document", "Handover notes for the quarter.")
    await put(index, people.employee, "TASK", "Handover task", "Write the handover notes.")


@pytest.mark.usefixtures("mixed_corpus")
async def test_type_filtering(harness: Harness, people: Org) -> None:
    assert len((await search(harness, people.employee, q="handover"))["hits"]) == 2
    tasks = await search(harness, people.employee, q="handover", type="TASK")
    assert [h["entityType"] for h in tasks["hits"]] == ["TASK"]
    documents = await search(harness, people.employee, q="handover", type="DOCUMENT")
    assert [h["entityType"] for h in documents["hits"]] == ["DOCUMENT"]
    both = await search(harness, people.employee, q="handover", type=["TASK", "DOCUMENT"])
    assert len(both["hits"]) == 2


# ── Scope enforcement ─────────────────────────────────────────────────────


@pytest.fixture
async def salary_corpus(index: SearchIndex, people: Org) -> None:
    await put(index, people.employee, "DOCUMENT", "Priya salary review", "Confidential compensation notes.")
    await put(index, people.colleague, "DOCUMENT", "Sam salary review", "Confidential compensation notes.")


@pytest.mark.usefixtures("salary_corpus")
async def test_never_returns_a_colleagues_content(harness: Harness, people: Org) -> None:
    assert titles(await search(harness, people.employee, q="compensation")) == ["Priya salary review"]


@pytest.mark.usefixtures("salary_corpus")
async def test_refuses_an_admin_searching_an_employee_workspace(harness: Harness, people: Org) -> None:
    response = await harness.http.get(
        f"{API}/search",
        token=people.admin.token,
        params={"q": "compensation", "subjectUserId": people.employee.user_id},
    )
    assert response.status_code == 404


@pytest.mark.usefixtures("salary_corpus")
async def test_hr_searches_with_elevated_access_and_it_is_audited(harness: Harness, people: Org) -> None:
    await harness.query("DELETE FROM audit_entries RETURNING id")
    body = await search(
        harness,
        people.hr,
        q="compensation",
        subjectUserId=people.employee.user_id,
        justification="Pay review",
    )
    assert titles(body) == ["Priya salary review"]
    entries = await harness.query(
        "SELECT justification FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    )
    assert [e["justification"] for e in entries] == ["Pay review"]


# ── Index maintenance ─────────────────────────────────────────────────────


async def index_row_id(harness: Harness, entity_id: str) -> str:
    rows = await harness.query("SELECT id FROM search_index_entries WHERE entity_id = :id", id=entity_id)
    return str(rows[0]["id"])


def flat(value: float = 0.01) -> list[float]:
    return [value] * 1024


async def test_a_task_created_through_the_api_is_indexed_via_outbox_relay_and_worker(
    harness: Harness, people: Org
) -> None:
    created = await harness.http.post(
        f"{API}/tasks",
        token=people.employee.token,
        json={"title": "Rotate the signing keys", "description": "Before the audit."},
    )
    assert created.status_code == 201
    await harness.container.relay.drain()
    assert await harness.container.search.worker.run_until_idle() == 1
    assert titles(await search(harness, people.employee, q="signing")) == ["Rotate the signing keys"]

    # Deleting it emits tasks.deleted; the same worker removes the entry.
    task_id = created.json()["id"]
    assert (
        await harness.http.delete(f"{API}/tasks/{task_id}", token=people.employee.token)
    ).status_code == 204
    await harness.container.relay.drain()
    await harness.container.search.worker.run_until_idle()
    assert (await harness.container.search.index.stats()).total == 0


async def test_clears_the_stale_embedding_when_content_changes(
    harness: Harness, index: SearchIndex, people: Org
) -> None:
    entity_id = await put(index, people.employee, "TASK", "Original", "original content")
    await index.attach_embedding(await index_row_id(harness, entity_id), flat())
    assert (await index.stats()).embedded == 1

    await put(index, people.employee, "TASK", "Original", "completely different content", entity_id)
    assert (await index.stats()).embedded == 0
    assert len(await index.pending_embedding(10)) == 1


async def test_keeps_the_embedding_when_only_the_title_changes(
    harness: Harness, index: SearchIndex, people: Org
) -> None:
    entity_id = await put(index, people.employee, "TASK", "First title", "unchanged body")
    await index.attach_embedding(await index_row_id(harness, entity_id), flat())
    await put(index, people.employee, "TASK", "Second title", "unchanged body", entity_id)
    assert (await index.stats()).embedded == 1


async def test_a_document_is_indexed_only_once_it_has_text(harness: Harness, people: Org) -> None:
    document_id = str(uuid.uuid4())
    await harness.query(
        "INSERT INTO documents (id, owner_id, filename, mime_type, size_bytes, storage_key, status, updated_at) "
        "VALUES (:id, :owner, 'plan.txt', 'text/plain', 10, :key, 'EXTRACTING', now()) RETURNING id",
        id=document_id,
        owner=people.employee.user_id,
        key=f"documents/{document_id}",
    )
    indexer = harness.container.search.indexer
    await indexer.index_document(document_id)
    assert (await harness.container.search.index.stats()).total == 0

    await harness.query(
        "UPDATE documents SET extracted_text = 'The quarterly roadmap', summary = 'A plan.' WHERE id = :id RETURNING id",
        id=document_id,
    )
    await indexer.index_document(document_id)
    rows = await harness.query(
        "SELECT title, content FROM search_index_entries WHERE entity_id = :id", id=document_id
    )
    assert rows == [{"title": "plan.txt", "content": "A plan.\n\nThe quarterly roadmap"}]


async def test_a_meeting_is_indexed_with_its_transcript(harness: Harness, people: Org) -> None:
    meeting_id = str(uuid.uuid4())
    await harness.query(
        "INSERT INTO meetings (id, owner_id, title, filename, mime_type, size_bytes, storage_key, status, "
        "transcribed_at, updated_at) VALUES (:id, :owner, 'Billing sync', 'a.mp3', 'audio/mpeg', 10, :key, "
        "'READY', now(), now()) RETURNING id",
        id=meeting_id,
        owner=people.employee.user_id,
        key=f"meetings/{meeting_id}",
    )
    for position, (speaker, text) in enumerate([("Priya", "Cutover is on the twelfth."), (None, "Agreed.")]):
        await harness.query(
            "INSERT INTO transcript_segments (meeting_id, owner_id, position, start_ms, end_ms, speaker, text) "
            "VALUES (:m, :o, :p, 0, 1, :s, :t) RETURNING id",
            m=meeting_id,
            o=people.employee.user_id,
            p=position,
            s=speaker,
            t=text,
        )
    await harness.container.search.indexer.index_meeting(meeting_id)
    assert titles(await search(harness, people.employee, q="cutover")) == ["Billing sync"]
    rows = await harness.query(
        "SELECT content FROM search_index_entries WHERE entity_id = :id", id=meeting_id
    )
    assert rows[0]["content"] == "Billing sync\n\nPriya: Cutover is on the twelfth.\nAgreed."


# ── Semantic relevance floor ──────────────────────────────────────────────


def unit_vector(hot: int) -> Sequence[float]:
    return [1.0 if i == hot else 0.0 for i in range(1024)]


async def self_scope(harness: Harness, user_id: str) -> WorkspaceScope:
    """A real self-scope, from the real authorize() — never hand-constructed."""
    container = harness.container
    return await WorkspaceScope.authorize(
        actor=AuthenticatedActor(UserId(user_id), "EMPLOYEE"),
        subject_user_id=UserId(user_id),
        policy=container.access_policy,
        directory=container.identity.subject_directory,
        audit=container.audit.trail,
    )


async def test_excludes_semantic_hits_below_the_similarity_floor(
    harness: Harness, index: SearchIndex, people: Org
) -> None:
    near = await put(index, people.employee, "DOCUMENT", "Relevant", "Relevant")
    far = await put(index, people.employee, "DOCUMENT", "Unrelated", "Unrelated")
    await index.attach_embedding(await index_row_id(harness, near), unit_vector(0))
    await index.attach_embedding(await index_row_id(harness, far), unit_vector(1))
    # A colleague's identical vector must never appear either.
    theirs = await put(index, people.colleague, "DOCUMENT", "Theirs", "Theirs")
    await index.attach_embedding(await index_row_id(harness, theirs), unit_vector(0))

    scope = await self_scope(harness, people.employee.user_id)
    query = RetrievalQuery(text="", candidate_limit=50)
    above = await index.semantic_search(scope, unit_vector(0), query, 0.25)
    assert [h.title for h in above] == ["Relevant"]
    assert above[0].score == pytest.approx(1.0)
    # Without a floor the orthogonal row comes back too — the noise the floor removes.
    assert len(await index.semantic_search(scope, unit_vector(0), query, -1)) == 2


async def test_requires_authentication(harness: Harness) -> None:
    assert (await harness.http.get(f"{API}/search", params={"q": "anything"})).status_code == 401
