"""The architecture rules, and proof that they reject what they should.

A rule that silently stops firing looks exactly like a rule that is obeyed —
the TypeScript implementation learned that once — so every rule here is also
run against code that breaks it, and must report the break.
"""

from __future__ import annotations

import ast
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "src" / "synapseos"
# The console script, not `python -m importlinter.cli`: that module has no
# entry point and exits 0 having checked nothing.
LINT_IMPORTS = str(Path(sys.executable).parent / "lint-imports")


def cross_module_violations(package_root: Path) -> list[str]:
    """Imports of another module's internals (anything below its root package)."""
    violations: list[str] = []
    modules_dir = package_root / "modules"
    for path in modules_dir.rglob("*.py"):
        own = path.relative_to(modules_dir).parts[0]
        tree = ast.parse(path.read_text(), filename=str(path))
        for node in ast.walk(tree):
            targets: list[str] = []
            if isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                targets = [node.module]
            elif isinstance(node, ast.Import):
                targets = [alias.name for alias in node.names]
            for target in targets:
                parts = target.split(".")
                if parts[:2] == ["synapseos", "modules"] and len(parts) > 3 and parts[2] != own:
                    violations.append(f"{path.relative_to(package_root.parent)}: {target}")
    return violations


def test_no_module_reaches_into_another_modules_internals() -> None:
    assert cross_module_violations(SOURCE) == []


def test_the_cross_module_check_catches_a_deep_import(tmp_path: Path) -> None:
    (tmp_path / "synapseos" / "modules" / "alpha" / "application").mkdir(parents=True)
    (tmp_path / "synapseos" / "modules" / "alpha" / "application" / "use_case.py").write_text(
        "from synapseos.modules.beta.domain.entity import Beta\nfrom synapseos.modules.beta import Allowed\n"
    )
    assert cross_module_violations(tmp_path / "synapseos") == [
        "synapseos/modules/alpha/application/use_case.py: synapseos.modules.beta.domain.entity"
    ]


def _fixture_package(root: Path) -> None:
    """A tiny package that breaks every import-linter contract exactly once."""
    files = {
        "synapseos/__init__.py": "",
        "synapseos/app.py": "",
        "synapseos/infra/__init__.py": "",
        "synapseos/kernel/__init__.py": "import fastapi\n",  # kernel imports a framework
        "synapseos/modules/__init__.py": "",
        "synapseos/modules/alpha/__init__.py": "",
        "synapseos/modules/alpha/domain/__init__.py": "import sqlalchemy\n",  # domain imports the database
        "synapseos/modules/alpha/application/__init__.py": "import fastapi\n",  # application imports HTTP
        "synapseos/modules/alpha/infrastructure/__init__.py": "",
        "synapseos/modules/alpha/interface/__init__.py": "",
        "synapseos/modules/alpha/domain/entity.py": "from synapseos.modules.alpha.application import x\n",  # outward
        # The orchestrator reads a domain module directly.
        "synapseos/modules/tasks/__init__.py": "",
        "synapseos/modules/assistant/__init__.py": "",
        "synapseos/modules/assistant/application/__init__.py": "",
        "synapseos/modules/assistant/application/agents.py": "",
        "synapseos/modules/assistant/application/orchestrator.py": "import synapseos.modules.tasks\n",
        "synapseos/modules/documents/__init__.py": "",
        "synapseos/modules/meetings/__init__.py": "",
        "synapseos/modules/search/__init__.py": "",
    }
    for relative, content in files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)


def test_every_import_linter_contract_rejects_known_bad_code(tmp_path: Path) -> None:
    config = tomllib.loads((ROOT / "pyproject.toml").read_text())["tool"]["importlinter"]
    contracts = config["contracts"]
    _fixture_package(tmp_path)

    lines = ["[importlinter]\nroot_package = synapseos\ninclude_external_packages = True\n"]
    for index, contract in enumerate(contracts):
        lines.append(f"[importlinter:contract:{index}]")
        for key, value in contract.items():
            if key == "containers":
                value = ["synapseos.modules.alpha"]
            rendered = "\n    ".join(value) if isinstance(value, list) else value
            lines.append(f"{key} =\n    {rendered}" if isinstance(value, list) else f"{key} = {rendered}")
        lines.append("")
    (tmp_path / ".importlinter").write_text("\n".join(lines))

    result = subprocess.run(
        [LINT_IMPORTS, str(tmp_path / ".importlinter")],
        cwd=tmp_path,
        env={"PYTHONPATH": str(tmp_path), "PATH": ""},
        capture_output=True,
        text=True,
        check=False,
    )
    output = result.stdout + result.stderr
    assert result.returncode != 0, output
    for contract in contracts:
        assert f"{contract['name']} BROKEN" in output, f"not enforced: {contract['name']}\n{output}"


def test_the_real_tree_keeps_every_contract() -> None:
    result = subprocess.run([LINT_IMPORTS], cwd=ROOT, capture_output=True, text=True, check=False)
    assert result.returncode == 0, result.stdout + result.stderr
    assert "0 broken" in result.stdout, result.stdout
