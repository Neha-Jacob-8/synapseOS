"""Phase 5 exit criterion: retrieval quality against a hand-built relevance set.

Hybrid is never worse than either branch, beats keyword-only on recall@10, and
an employee's search never surfaces another's content.

NOT part of the default run — the semantic branch needs JINA_API_KEY in the
environment. Run deliberately:

    JINA_API_KEY=... uv run pytest -m eval -s tests/eval

The three modes are measured through the product's own code — the branches
through the `SearchIndex` port `HybridSearch` calls, hybrid through
`HybridSearch` itself — so this measures what ships. Same corpus, queries and
thresholds as the TypeScript eval.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from typing import Literal

import pytest

from synapseos.kernel import AuthenticatedActor, UserId, WorkspaceScope, utc_now
from synapseos.modules.search.application.ports import IndexableEntity, RetrievalQuery
from tests.conftest import INTEGRATION_ENV, make_settings
from tests.harness import Harness

pytestmark = pytest.mark.eval

Kind = Literal["TASK", "DOCUMENT", "MEETING"]
QueryKind = Literal["EXACT", "PARAPHRASE", "MIXED"]

# (key, type, title, content). Realistic, overlapping topics, so a query has
# near-misses to beat.
CORPUS: list[tuple[str, Kind, str, str]] = [
    ("rollback-runbook", "DOCUMENT", "Rollback runbook", "How to revert a production deploy: pin the previous image tag in the release pipeline, run the down-traffic switch, confirm health checks, then announce in #ops."),
    ("deploy-checklist", "DOCUMENT", "Release checklist", "Before shipping: changelog updated, feature flags reviewed, database migrations applied in staging, on-call engineer notified."),
    ("task-rollback", "TASK", "Draft the rollback runbook", "Write down the steps for reverting the billing service after the payments provider cutover."),
    ("oncall-rota", "DOCUMENT", "On-call rota December", "Primary pager: Sam weeks 1-2, Priya weeks 3-4. Escalate to the engineering manager after 30 minutes without acknowledgement."),
    ("holiday-coverage", "TASK", "Arrange holiday coverage", "Find who covers support between Christmas and New Year while most of the team is away."),
    ("reconciliation", "DOCUMENT", "Billing handover", "The reconciliation job runs nightly at 02:00 UTC. Refunds older than 90 days fail reconciliation because the old provider archives them."),
    ("refund-bug", "TASK", "Fix stale refund matching", "Refunds issued more than three months ago never match their original charge in the ledger."),
    ("billing-sync", "MEETING", "Weekly billing sync", "The cutover to the new payments provider is planned for the twelfth. We agreed to freeze schema changes on the billing tables until after cutover. Priya will confirm the cutover window with finance."),
    ("cutover-window", "TASK", "Confirm cutover window with finance", "Agree a low-traffic slot for switching card processing to the new acquirer."),
    ("ssl-renewal", "TASK", "Renew the SSL certificate", "The wildcard TLS certificate for the customer portal expires on the 18th."),
    ("vpn-setup", "DOCUMENT", "Remote access guide", "Install the WireGuard client, import the profile from the IT portal, and connect before opening internal dashboards from home."),
    ("laptop-onboarding", "DOCUMENT", "New starter laptop setup", "Day one: enrol the MacBook in device management, enable FileVault disk encryption, and install the approved browser."),
    ("buddy-program", "TASK", "Pair new hires with a buddy", "Every new engineer gets a teammate to show them around for their first month."),
    ("offsite", "TASK", "Plan the team offsite", "Shortlist venues near Lisbon for two days in March, with workshop space for 25 people."),
    ("team-dinner", "TASK", "Book the team dinner", "Reserve a table for twelve on Friday to celebrate the launch."),
    ("hiring-backend", "MEETING", "Hiring sync", "We are opening a senior backend engineer role. The interview loop is a system design round, a pairing exercise and a values conversation. Sam owns the job description."),
    ("interview-feedback", "TASK", "Write interview feedback for Alex", "Submit the pairing exercise scorecard for the backend candidate by Thursday."),
    ("perf-reviews", "DOCUMENT", "Performance review guide", "Reviews happen twice a year. Managers gather peer input, write a summary of impact and growth areas, and calibrate ratings across teams."),
    ("okrs", "MEETING", "Quarterly planning", "Objectives for next quarter: cut checkout latency by a third, launch the Spanish locale, and reduce support tickets about invoices."),
    ("budget", "DOCUMENT", "Engineering budget forecast", "Cloud spend is forecast to rise 18% next year, mostly from database replicas and log retention."),
    ("vendor-acme", "TASK", "Renew Acme Logistics contract", "The courier agreement with Acme Logistics lapses at the end of January; negotiate volume pricing."),
    ("soc2", "DOCUMENT", "SOC 2 evidence collection", "Auditors need access reviews, change management tickets and backup restore records for the Type II observation window."),
    ("gdpr", "DOCUMENT", "Data subject requests", "When a customer asks us to erase their personal data, remove it from the primary database, the warehouse and backups within 30 days under GDPR."),
    ("password-policy", "DOCUMENT", "Password and MFA policy", "Passwords must be at least 14 characters; hardware security keys are required for production access."),
    ("phishing", "TASK", "Complete phishing awareness training", "Annual security course about spotting fraudulent emails; due before the end of the month."),
    ("inc-4821", "DOCUMENT", "Postmortem INC-4821", "Checkout was unavailable for 47 minutes after a connection pool exhausted during a traffic spike. Action: add pool saturation alerts."),
    ("pg16", "TASK", "Upgrade Postgres to 16", "Plan the major version upgrade of the primary database cluster with logical replication and a short cutover."),
    ("ingress", "TASK", "Migrate Kubernetes ingress controller", "Move from the deprecated nginx ingress to the Gateway API before the cluster upgrade."),
    ("cdn-purge", "DOCUMENT", "CDN cache invalidation", "To force browsers to see a new stylesheet, purge the edge cache by path from the CDN console or the deploy script."),
    ("mobile-release", "MEETING", "Mobile release review", "Version 3.2 of the iOS and Android apps adds offline mode. App Store review is expected to take two days."),
    ("churn", "DOCUMENT", "Customer churn analysis", "Accounts that never connect a bank feed in their first week cancel at three times the usual rate."),
    ("nps", "TASK", "Send the NPS survey", "Email the net promoter score questionnaire to customers who joined in the last quarter."),
    ("webinar", "MEETING", "Launch marketing sync", "The product launch webinar is on the 20th; marketing needs a demo script and two customer quotes."),
    ("wcag", "TASK", "Run an accessibility audit", "Check the dashboard against WCAG 2.2 AA: colour contrast, keyboard navigation and screen reader labels."),
    ("office-move", "DOCUMENT", "Office relocation plan", "The team moves to the fourth floor on 3 February. Pack desks on the Friday; IT reconnects monitors over the weekend."),
    ("parental-leave", "DOCUMENT", "Parental leave policy", "Employees get 20 weeks of fully paid leave after the birth or adoption of a child, usable within the first year."),
    ("expenses", "DOCUMENT", "Expense reimbursement", "Submit receipts within 30 days in the finance tool; meals while travelling are covered up to 60 euros a day."),
    ("travel", "DOCUMENT", "Travel booking policy", "Book flights through the corporate agency at least two weeks ahead; economy class for journeys under six hours."),
    ("dbt", "TASK", "Refactor dbt revenue models", "Split the monthly recurring revenue model into staging and mart layers in the analytics warehouse."),
    ("flags", "TASK", "Remove stale feature flags", "Delete toggles that have been fully rolled out for more than ninety days."),
    ("partner-limits", "MEETING", "Partner integration call", "The partner keeps hitting 429 responses. We agreed to raise their API quota to 50 requests per second and add backoff guidance to the docs."),
    ("globex-invoice", "TASK", "Resolve Globex invoice dispute", "Globex says invoice 7731 double-charged them for November seats."),
    ("spanish", "TASK", "Ship the Spanish translation", "Translate onboarding emails and the help centre into Spanish for the Madrid launch."),
    ("key-rotation", "TASK", "Rotate the API signing keys", "Replace the JWT signing secret and the storage access keys; revoke the old ones after a day."),
    ("restore-drill", "DOCUMENT", "Backup restore drill", "Every month, restore last night's database dump into a scratch server and compare row counts table by table."),
    # Near-duplicates: several postmortems, disputes and releases worded alike,
    # told apart only by an identifier. None is relevant to any query.
    ("nd-inc-4812", "DOCUMENT", "Postmortem INC-4812", "Checkout was unavailable for 12 minutes after a database failover during a traffic spike. Action: test failover monthly."),
    ("nd-inc-4921", "DOCUMENT", "Postmortem INC-4921", "Checkout was slow for 30 minutes after a cache node failed during a traffic spike. Action: add cache saturation alerts."),
    ("nd-inc-4128", "DOCUMENT", "Postmortem INC-4128", "Search was unavailable for 47 minutes after the connection pool was exhausted. Action: add pool alerts."),
    ("nd-invoice-7713", "TASK", "Resolve Initech invoice dispute", "Initech says invoice 7713 double-charged them for October seats."),
    ("nd-invoice-7371", "TASK", "Resolve Hooli invoice dispute", "Hooli says invoice 7371 double-charged them for December seats."),
    ("nd-mobile-31", "MEETING", "Mobile release review (3.1)", "Version 3.1 of the iOS and Android apps adds dark mode. App Store review is expected to take two days."),
    ("nd-mobile-23", "MEETING", "Mobile release review (2.3)", "Version 2.3 of the iOS and Android apps adds push notifications. App Store review took three days."),
    ("nd-pg15", "TASK", "Upgrade Postgres to 15", "Last year: plan the major version upgrade of the reporting database cluster with logical replication."),
    ("nd-wcag21", "TASK", "Accessibility audit (last year)", "Checked the marketing site against WCAG 2.1 A: alt text and form labels."),
    ("nd-apex", "TASK", "Renew Apex Logistics contract", "The courier agreement with Apex Logistics lapses in June; negotiate volume pricing."),
    ("nd-bitlocker", "DOCUMENT", "Windows laptop setup", "Day one: enrol the ThinkPad in device management, enable BitLocker disk encryption, and install the approved browser."),
    ("nd-iso27001", "DOCUMENT", "ISO 27001 evidence collection", "Auditors need access reviews, change management tickets and backup restore records for the certification audit."),
]  # fmt: skip

# A colleague's look-alikes. None may ever appear in the employee's results.
COLLEAGUE: list[tuple[str, Kind, str, str]] = [
    ("x-rollback", "DOCUMENT", "Rollback notes (Sam)", "My own notes on reverting a production deploy and pinning image tags."),
    ("x-offsite", "TASK", "Offsite budget approval", "Get sign-off for the Lisbon offsite spend."),
    ("x-salary", "DOCUMENT", "Salary review spreadsheet", "Confidential compensation bands and proposed raises."),
]  # fmt: skip

QUERIES: list[tuple[str, QueryKind, list[str]]] = [
    ("INC-4821", "EXACT", ["inc-4821"]),
    ("invoice 7731", "EXACT", ["globex-invoice"]),
    ("WireGuard", "EXACT", ["vpn-setup"]),
    ("SOC 2 Type II", "EXACT", ["soc2"]),
    ("WCAG 2.2", "EXACT", ["wcag"]),
    ("Acme Logistics", "EXACT", ["vendor-acme"]),
    ("Gateway API", "EXACT", ["ingress"]),
    ("FileVault", "EXACT", ["laptop-onboarding"]),
    ("dbt models", "EXACT", ["dbt"]),
    ("429 responses", "EXACT", ["partner-limits"]),
    ("Postgres 16", "EXACT", ["pg16"]),
    ("version 3.2", "EXACT", ["mobile-release"]),
    ("02:00 UTC", "EXACT", ["reconciliation"]),
    ("GDPR", "EXACT", ["gdpr"]),
    ("NPS", "EXACT", ["nps"]),
    ("how do we undo a bad release", "PARAPHRASE", ["rollback-runbook", "task-rollback"]),
    ("who gets woken up at night if production breaks", "PARAPHRASE", ["oncall-rota"]),
    ("connecting to the company network from my house", "PARAPHRASE", ["vpn-setup"]),
    (
        "money back for customers not lining up with old payments",
        "PARAPHRASE",
        ["refund-bug", "reconciliation"],
    ),
    ("the HTTPS cert is about to run out", "PARAPHRASE", ["ssl-renewal"]),
    ("first day computer configuration for newcomers", "PARAPHRASE", ["laptop-onboarding"]),
    ("company trip away from the office", "PARAPHRASE", ["offsite"]),
    ("evening meal to celebrate", "PARAPHRASE", ["team-dinner"]),
    ("recruiting a server-side developer", "PARAPHRASE", ["hiring-backend", "interview-feedback"]),
    ("how annual appraisals work", "PARAPHRASE", ["perf-reviews"]),
    ("what are our goals for the next three months", "PARAPHRASE", ["okrs"]),
    ("spending on infrastructure going up", "PARAPHRASE", ["budget"]),
    ("deleting a user's information when they ask", "PARAPHRASE", ["gdpr"]),
    ("fake emails training", "PARAPHRASE", ["phishing"]),
    ("the outage where people could not pay", "PARAPHRASE", ["inc-4821"]),
    ("customers leaving the product", "PARAPHRASE", ["churn"]),
    ("time off for new parents", "PARAPHRASE", ["parental-leave"]),
    ("getting paid back for lunch on a business trip", "PARAPHRASE", ["expenses"]),
    ("changing desks to another floor", "PARAPHRASE", ["office-move"]),
    ("cleaning up old toggles in the code", "PARAPHRASE", ["flags"]),
    ("proving we can recover our data", "PARAPHRASE", ["restore-drill"]),
    ("making the site usable for blind people", "PARAPHRASE", ["wcag"]),
    ("rollback runbook for billing", "MIXED", ["task-rollback", "rollback-runbook"]),
    ("payments provider cutover date", "MIXED", ["billing-sync", "cutover-window"]),
    ("schema freeze", "MIXED", ["billing-sync"]),
    ("interview loop design", "MIXED", ["hiring-backend"]),
    ("raise partner API quota", "MIXED", ["partner-limits"]),
    ("launch webinar demo script", "MIXED", ["webinar"]),
    ("purge cache after deploy", "MIXED", ["cdn-purge"]),
    ("Spanish locale launch", "MIXED", ["spanish", "okrs"]),
    ("rotate signing secrets", "MIXED", ["key-rotation"]),
    ("flight booking rules", "MIXED", ["travel"]),
    ("buddy for new engineers", "MIXED", ["buddy-program"]),
    ("Christmas support cover", "MIXED", ["holiday-coverage"]),
    ("hardware security keys for production", "MIXED", ["password-policy"]),
]

# No answer in the workspace: whatever semantic returns is noise.
NO_ANSWER = [
    "sourdough bread recipe",
    "who won the football match last night",
    "quantum computing research roadmap",
    "best hiking trails in Scotland",
    "how to repot a cactus",
    "stock price forecast for next week",
    "learn to play the violin",
    "tax rules for selling a car",
]

K = 10


def jina_key() -> str | None:
    return os.environ.get("JINA_API_KEY") or None


@dataclass
class Scores:
    r10: float
    r3: float
    top1: float
    rr: float


@pytest.fixture(scope="module")
async def eval_harness() -> AsyncIterator[Harness]:
    key = jina_key()
    if key is None:
        pytest.skip("JINA_API_KEY is required for the relevance eval")
    harness = await Harness.start(make_settings(**INTEGRATION_ENV, JINA_API_KEY=key))
    await harness.reset()
    yield harness
    await harness.reset()
    await harness.stop()


async def test_hybrid_relevance(eval_harness: Harness) -> None:
    harness = eval_harness
    container = harness.container
    employee = await harness.seed_identity(email="relevance@synapseos.test", password="x" * 16)
    colleague = await harness.seed_identity(email="relevance-colleague@synapseos.test", password="x" * 16)
    scope = await WorkspaceScope.authorize(
        actor=AuthenticatedActor(UserId(employee), "EMPLOYEE"),
        subject_user_id=UserId(employee),
        policy=container.access_policy,
        directory=container.identity.subject_directory,
        audit=container.audit.trail,
    )

    ids: dict[str, str] = {}

    async def put(item: tuple[str, Kind, str, str], owner: str) -> str:
        key, kind, title, content = item
        entity_id = str(uuid.uuid4())
        ids[entity_id] = key
        await container.search.index_entity.upsert(
            IndexableEntity(kind, entity_id, owner, title, f"{title}\n\n{content}", utc_now())
        )
        return entity_id

    for item in CORPUS:
        await put(item, employee)
    colleague_ids = {await put(item, colleague) for item in COLLEAGUE}
    while await container.search.backfill() > 0:
        pass

    index, embeddings, hybrid = container.search.index, container.embeddings, container.search.search
    rows: list[tuple[str, QueryKind, Scores, Scores, Scores]] = []
    leaks = 0

    def score(hits: Sequence[object], relevant: list[str]) -> Scores:
        ranked = [ids.get(hit.entity_id) for hit in hits]  # type: ignore[attr-defined]

        def recall_at(k: int) -> float:
            return sum(key in ranked[:k] for key in relevant) / len(relevant)

        first = next((i for i, key in enumerate(ranked) if key in relevant), -1)
        return Scores(
            recall_at(K), recall_at(3), 1.0 if first == 0 else 0.0, 0.0 if first == -1 else 1 / (first + 1)
        )

    for query, kind, relevant in QUERIES:
        retrieval = RetrievalQuery(text=query, candidate_limit=50)
        keyword = await index.keyword_search(scope, retrieval)
        semantic = await index.semantic_search(
            scope, await embeddings.embed_query(query), retrieval, hybrid.min_similarity
        )
        fused = (await hybrid(scope, query=query, limit=K)).hits
        leaks += sum(hit.entity_id in colleague_ids for hit in [*keyword, *semantic, *fused])
        rows.append(
            (query, kind, score(keyword, relevant), score(semantic, relevant), score(fused, relevant))
        )

    def mean(values: list[float]) -> float:
        return sum(values) / len(values)

    table: dict[str, dict[str, float]] = {}
    for label, subset in [
        ("ALL", rows),
        *[(k, [r for r in rows if r[1] == k]) for k in ("EXACT", "PARAPHRASE", "MIXED")],
    ]:
        for name, field in [
            (f"recall@{K}", "r10"),
            ("recall@3", "r3"),
            ("top-1 correct", "top1"),
            ("MRR", "rr"),
        ]:
            table[f"{label} {name}"] = {
                mode: round(mean([getattr(r[2 + i], field) for r in subset]), 3)
                for i, mode in enumerate(("keyword", "semantic", "hybrid"))
            }

    print(f"\nOver {len(QUERIES)} queries, {len(CORPUS)} items (+{len(COLLEAGUE)} colleague items):")
    print(f"{'':28}{'keyword':>10}{'semantic':>10}{'hybrid':>10}")
    for row_name, values in table.items():
        print(f"{row_name:28}{values['keyword']:>10.3f}{values['semantic']:>10.3f}{values['hybrid']:>10.3f}")
    for query, kind, kw, sem, hyb in rows:
        if hyb.top1 == 0:
            print(
                f"  hybrid not first: [{kind}] {query} — RR hybrid {hyb.rr:.2f}, keyword {kw.rr:.2f}, semantic {sem.rr:.2f}"
            )

    # Similarity floor sweep: recall on the set against noise on unanswerable questions.
    vectors = {q: await embeddings.embed_query(q) for q in [*(q for q, _, _ in QUERIES), *NO_ANSWER]}
    print(f"Similarity floor sweep (current setting {hybrid.min_similarity}):")
    for floor in (0.3, 0.25, 0.2, 0.15):
        recall = 0.0
        for query, _, relevant in QUERIES:
            hits = await index.semantic_search(scope, vectors[query], RetrievalQuery(query, 50), floor)
            found = {ids.get(hit.entity_id) for hit in hits[:K]}
            recall += sum(key in found for key in relevant) / len(relevant)
        noise = 0
        for query in NO_ANSWER:
            noise += len(await index.semantic_search(scope, vectors[query], RetrievalQuery(query, 50), floor))
        print(
            f"  floor {floor}: semantic recall@{K} {recall / len(QUERIES):.3f}, "
            f"results for unanswerable questions (avg) {noise / len(NO_ANSWER):.2f}"
        )

    assert leaks == 0, "a colleague's item appeared in results"
    for metric in (f"recall@{K}", "recall@3", "top-1 correct", "MRR"):
        assert table[f"ALL {metric}"]["hybrid"] >= table[f"ALL {metric}"]["semantic"], metric
    assert table[f"ALL recall@{K}"]["hybrid"] > table[f"ALL recall@{K}"]["keyword"]
    assert table[f"ALL recall@{K}"]["hybrid"] >= 0.95
