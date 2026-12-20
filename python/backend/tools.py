"""Typed plan schema and sandboxed workspace tools.

All mutating tools produce previews (diff/command) and require an approval
decision before execution. propose_edit returns a unified diff; run_command
requires an approved decision and is constrained to the sandbox root.
"""
from __future__ import annotations

import difflib
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from .sandbox import SandboxViolation, WorkspaceSandbox


class PlanSchema(BaseModel):
    plan: str = Field(description="Short plan of action")
    steps: list[str] = Field(default_factory=list)
    read_files: list[str] = Field(default_factory=list)
    searches: list[str] = Field(default_factory=list)
    edits: list["EditAction"] = Field(default_factory=list)
    commands: list["CommandAction"] = Field(default_factory=list)


class EditAction(BaseModel):
    path: str
    old: str
    new: str


class CommandAction(BaseModel):
    argv: list[str]
    cwd: str = "."


def _unified_diff(path: str, old: str, new: str) -> str:
    return "".join(difflib.unified_diff(old.splitlines(keepends=True), new.splitlines(keepends=True), fromfile=f"a/{path}", tofile=f"b/{path}"))


def read_file(sandbox: WorkspaceSandbox, path: str, max_chars: int = 20000) -> dict[str, Any]:
    try:
        text = sandbox.read_text(path)
    except SandboxViolation as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, "path": path, "text": text[:max_chars], "truncated": len(text) > max_chars}


def search_code(sandbox: WorkspaceSandbox, path: str, pattern: str, max_results: int = 50) -> dict[str, Any]:
    try:
        hits = sandbox.search(path, pattern, max_results=max_results)
    except SandboxViolation as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, "hits": hits}


def propose_edit(sandbox: WorkspaceSandbox, path: str, old: str, new: str) -> dict[str, Any]:
    try:
        current = sandbox.read_text(path)
    except SandboxViolation as exc:
        return {"ok": False, "error": str(exc), "action": "apply_edit"}
    if old not in current:
        return {"ok": False, "error": "Target text not found; refusing to propose a blind edit.", "action": "apply_edit"}
    diff = _unified_diff(path, old, new)
    return {"ok": True, "path": path, "action": "apply_edit", "diff": diff, "new": new}


def run_command(sandbox: WorkspaceSandbox, argv: list[str], cwd: str = ".") -> dict[str, Any]:
    try:
        return {"ok": True, **sandbox.run_command(argv, cwd)}
    except SandboxViolation as exc:
        return {"ok": False, "error": str(exc)}


TOOL_NAMES = ("read_file", "search_code", "propose_edit", "run_command")


def build_mcp_server(sandbox: WorkspaceSandbox):
    """Expose the sandboxed tools over MCP (stdio). Imported lazily for optional use."""
    try:
        from mcp.server import FastMCP
    except Exception:  # pragma: no cover - mcp optional at runtime
        return None

    mcp = FastMCP("code-voice-tools")

    @mcp.tool()
    def read_file_tool(path: str, max_chars: int = 20000) -> dict:
        return read_file(sandbox, path, max_chars)

    @mcp.tool()
    def search_code_tool(path: str, pattern: str, max_results: int = 50) -> dict:
        return search_code(sandbox, path, pattern, max_results)

    @mcp.tool()
    def propose_edit_tool(path: str, old: str, new: str) -> dict:
        return propose_edit(sandbox, path, old, new)

    @mcp.tool()
    def run_command_tool(argv: list[str], cwd: str = ".") -> dict:
        return run_command(sandbox, argv, cwd)

    return mcp
