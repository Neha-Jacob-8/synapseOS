from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.infra.groq import GroqClient
from synapseos.kernel import Clock
from synapseos.modules.assistant.application.agents import AgentCatalog
from synapseos.modules.assistant.application.ports import AssistantRepository, AssistantSettings, ChatModel
from synapseos.modules.assistant.application.runtime import AgentRunner
from synapseos.modules.assistant.application.use_cases import (
    AssistantUsage,
    Conversations,
    Converse,
    ResolvePendingAction,
    RunAgent,
)
from synapseos.modules.assistant.infrastructure.groq_chat_model import GroqChatModel
from synapseos.modules.assistant.infrastructure.repository import SqlAssistantRepository
from synapseos.modules.documents import DocumentUseCases
from synapseos.modules.meetings import ActionItemUseCases, MeetingUseCases
from synapseos.modules.search import HybridSearch
from synapseos.modules.tasks import TaskUseCases


@dataclass(frozen=True, slots=True)
class AssistantServices:
    model: ChatModel
    settings: AssistantSettings
    repository: AssistantRepository
    catalog: AgentCatalog
    runner: AgentRunner
    converse: Converse
    conversations: Conversations
    pending_actions: ResolvePendingAction
    usage: AssistantUsage
    run_agent: RunAgent


def build_assistant(
    *,
    settings: Settings,
    db: AsyncEngine,
    clock: Clock,
    groq: GroqClient | None,
    tasks: TaskUseCases,
    meetings: MeetingUseCases,
    action_items: ActionItemUseCases,
    documents: DocumentUseCases,
    search: HybridSearch,
    model: ChatModel | None = None,
    assistant_settings: AssistantSettings | None = None,
) -> AssistantServices:
    model = model or GroqChatModel(groq, settings.ASSISTANT_MODEL)
    switches = assistant_settings or AssistantSettings(
        enabled=settings.ASSISTANT_ENABLED,
        daily_token_limit=settings.ASSISTANT_DAILY_TOKEN_LIMIT,
        harness_enabled=settings.ASSISTANT_HARNESS_ENABLED,
    )
    repository = SqlAssistantRepository(db)
    catalog = AgentCatalog(tasks, meetings, action_items, documents, search, clock)
    runner = AgentRunner(model)
    return AssistantServices(
        model=model,
        settings=switches,
        repository=repository,
        catalog=catalog,
        runner=runner,
        converse=Converse(repository, switches, catalog, runner, clock),
        conversations=Conversations(repository, switches),
        pending_actions=ResolvePendingAction(repository, switches, tasks),
        usage=AssistantUsage(repository, clock),
        run_agent=RunAgent(catalog, runner, switches, clock),
    )
