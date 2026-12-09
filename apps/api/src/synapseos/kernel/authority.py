"""The authority model (IMPLEMENTATION_PLAN.md §1.2).

Roles are NOT a rank. `Employee < HR < Admin` would silently grant Admin read
access to every employee's private notes. Authority is two orthogonal axes —
administrative capability (what account operations may I perform?) and
workspace access (whose personal data may I read?). Admin has the most of the
first and the least of the second, so capability is an explicit set per role
and nothing in the system compares two roles.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final, Literal, get_args

from synapseos.kernel.ids import UserId

Role = Literal["ADMIN", "HR", "EMPLOYEE"]
ROLES: Final[tuple[Role, ...]] = get_args(Role)

Capability = Literal[
    "hr_account:manage",
    "org_settings:manage",
    "employee_account:manage",
    # Held by ADMIN and HR; WHOSE password is constrained by `manageable_roles`.
    "account_credential:reset",
    # The workspace-access axis. Every grant is audited (WorkspaceScope.authorize).
    "employee_workspace:read",
    # Moving a task out of one employee's workspace into another's. Writes to
    # two workspaces, so it needs workspace access to the source as well
    # (the route asks for both) and is audited.
    "employee_task:reassign",
    "audit_log:read",
]


def is_role(value: object) -> bool:
    return isinstance(value, str) and value in ROLES


# The whole authority model. Note what ADMIN does NOT have:
# `employee_workspace:read`. That absence is the privacy property.
_ROLE_CAPABILITIES: Final[dict[Role, tuple[Capability, ...]]] = {
    "ADMIN": ("hr_account:manage", "account_credential:reset", "org_settings:manage", "audit_log:read"),
    "HR": (
        "employee_account:manage",
        "account_credential:reset",
        "employee_workspace:read",
        "employee_task:reassign",
    ),
    "EMPLOYEE": (),
}


@dataclass(frozen=True, slots=True)
class AuthenticatedActor:
    """An authenticated caller. A deactivated account never produces one."""

    user_id: UserId
    role: Role


class AccessPolicy:
    """Stateless capability lookup — a function of the grant table and nothing else."""

    def can(self, actor: AuthenticatedActor, capability: Capability) -> bool:
        return capability in _ROLE_CAPABILITIES[actor.role]

    def capabilities_of(self, role: Role) -> tuple[Capability, ...]:
        return _ROLE_CAPABILITIES[role]

    def manageable_roles(self, actor: AuthenticatedActor) -> list[Role]:
        """Which roles may this actor create, deactivate or reset? "HR cannot mint
        an Admin" is stated here, once."""
        roles: list[Role] = []
        if self.can(actor, "hr_account:manage"):
            roles.append("HR")
        if self.can(actor, "employee_account:manage"):
            roles.append("EMPLOYEE")
        return roles
