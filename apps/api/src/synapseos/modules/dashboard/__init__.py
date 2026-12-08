"""Dashboard & recommendations (Phase 9): a read model kept current by domain
events, so the landing page is one primary-key read. Depends on no other
module's code — it learns about changes from the outbox, like search."""
