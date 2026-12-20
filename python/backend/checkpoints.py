"""Checkpointing keyed by {workspace_hash}:{thread_id}.

Prefers the AsyncSqliteSaver from the optional langgraph-checkpoint-sqlite package when it is installed; otherwise falls back to InMemorySaver (functional, per-process) so
the graph still resumes correctly within a process. The workspace hash and
thread id are combined into the checkpoint thread id exactly as specified.
"""
from __future__ import annotations

import contextlib
import hashlib
import os
from pathlib import Path
from typing import Any, AsyncIterator

try:  # pragma: no cover - depends on installed langgraph distribution
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver  # type: ignore

    _HAS_ASYNC_SQLITE = True
except Exception:  # pragma: no cover
    AsyncSqliteSaver = None  # type: ignore
    _HAS_ASYNC_SQLITE = False

from langgraph.checkpoint.memory import InMemorySaver


def workspace_hash(workspace_path: str | Path) -> str:
    return hashlib.sha256(str(Path(workspace_path).resolve()).encode("utf-8")).hexdigest()[:16]


def thread_key(workspace_path: str | Path, thread_id: str) -> str:
    return f"{workspace_hash(workspace_path)}:{thread_id}"


@contextlib.asynccontextmanager
async def open_checkpointer(db_path: str | Path | None = None) -> AsyncIterator[Any]:
    """Yield a checkpointer, keeping any SQLite connection open for the app life.

    When a database path is configured and the installed langgraph distribution
    ships AsyncSqliteSaver, the saver is initialized and its setup() hook runs.
    Otherwise an InMemorySaver is used so resume still works within a process.
    """
    if db_path and _HAS_ASYNC_SQLITE and AsyncSqliteSaver is not None:
        async with AsyncSqliteSaver.from_conn_string(str(db_path)) as saver:
            setup = getattr(saver, "setup", None)
            if setup is not None:
                try:
                    await setup()
                except Exception:  # noqa: BLE001 - setup is best-effort
                    pass
            yield saver
    else:
        yield InMemorySaver()