"""LangGraph orchestration: context_loader -> planner_agent -> approval_gate
-> tool_executor -> synthesizer, compiled once per workspace with checkpointing.

Mutating actions (apply_edit / delete_file / run_command) pass through an
interrupt() HITL gate and resume via Command(resume={"decision": ...}).
Planner uses a strict Pydantic JSON-schema (PlanSchema) prompt at temperature 0
when the model cannot reliably tool-call.
"""
from __future__ import annotations

import json
from typing import Any, Annotated, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

from .checkpoints import thread_key
from .config import get_provider_config
from .models import ResilientModelRouter
from .sandbox import WorkspaceSandbox
from .tools import PlanSchema, _unified_diff, propose_edit, run_command, search_code, read_file


class GraphState(TypedDict, total=False):
    messages: list[BaseMessage]
    history: list[dict[str, str]]
    active_context: str
    question: str
    lang: str
    workspace_path: str
    interaction_mode: str
    context: str
    plan: dict[str, Any]
    decision: str | None
    executed: list[dict[str, Any]]
    final_text: str
    spoken_text: str
    provider: str
    model: str | None
    events: list[dict[str, Any]]
    error: str | None


def _system_prompt(lang: str, mode: str) -> str:
    lang_line = "Respond in Hindi (Devanagari)." if lang == "hi-IN" else "Respond naturally in Hinglish using Latin script." if lang == "hi-Latn" else "Respond in English."
    if mode == "voice":
        lang_line += " In voice mode respond in 1-3 natural spoken sentences; never read raw code, diffs, or Markdown aloud."
    else:
        lang_line += " Answer in GitHub-flavored Markdown for the editor panel; include path:line citations and diff/code blocks when useful."
    return (
        "You are a coding agent with workspace tools. Use context_loader/planner/tool_executor/synthesizer. "
        + lang_line
    )


def _build_router(config: dict[str, Any]) -> ResilientModelRouter:
    provider = config.get("provider") or "openrouter"
    settings = config.get("settings") or {}
    cred = config.get("credential")
    pc = get_provider_config(provider, settings)
    transport = config.get("transport")
    return ResilientModelRouter(pc, cred, transport=transport)


async def context_loader(state: GraphState, config: RunnableConfig) -> dict[str, Any]:
    sandbox: WorkspaceSandbox = config["configurable"]["sandbox"]
    question = state.get("question", "")
    parts: list[str] = []
    active_context = state.get("active_context") or ""
    if active_context:
        parts.append("Active editor context:\n" + active_context[:10000])
    # Give the planner enough project shape to create files in the right stack
    # and follow existing conventions, even for broad requests like "make a todo app".
    for path in ("package.json", "pyproject.toml", "requirements.txt", "README.md"):
        if sandbox.exists(path):
            try:
                parts.append(f"--- {path} ---\n{sandbox.read_text(path)[:2500]}")
            except Exception:  # noqa: BLE001
                pass
    try:
        import re

        terms = [term for term in re.findall(r"[\w]{3,}", question or "", re.UNICODE) if term.lower() not in {"make", "create", "build", "please", "with", "that", "this", "from", "find", "fix", "error", "issue", "app"}]
        pattern = r"\b(?:" + "|".join(re.escape(term) for term in terms[:8]) + r")\b" if terms else r"\b(?:def|class|function|TODO|FIXME)\b"
        hits = search_code(sandbox, ".", pattern, max_results=30)
        if hits.get("ok"):
            for h in hits["hits"]:
                parts.append(f"{h['file']}:{h['line']}: {h['text']}")
    except Exception:  # noqa: BLE001
        pass
    context = "\n".join(parts)
    messages = list(state.get("messages") or [])
    messages.append(SystemMessage(content=f"Workspace context (source of truth):\n{context}" if context else "No matching workspace context found."))
    return {"context": context, "messages": messages}


def _term(question: str) -> str:
    import re

    words = re.findall(r"[\w]{3,}", question or "")
    return words[0] if words else "the"


async def planner_agent(state: GraphState, config: RunnableConfig) -> dict[str, Any]:
    router = _build_router(config["configurable"])
    lang = state.get("lang", "en-US")
    mode = state.get("interaction_mode", "text")
    schema_hint = PlanSchema.model_json_schema()
    system = _system_prompt(lang, mode) + (
        "\n\nReturn ONLY a JSON object matching this schema (no prose):\n" + json.dumps(schema_hint)
        if mode != "voice" else
        "\n\nKeep the plan short; the user will hear a spoken summary."
    )
    history_messages: list[BaseMessage] = []
    for item in state.get("history") or []:
        role, content = item.get("role"), item.get("content", "")
        if not isinstance(content, str) or not content.strip():
            continue
        if role == "user":
            history_messages.append(HumanMessage(content=content))
        elif role == "assistant":
            history_messages.append(AIMessage(content=content))
    context = state.get("context") or "No workspace context was found."
    messages = [SystemMessage(content=system + "\n\nWorkspace context and project conventions:\n" + context), *history_messages, HumanMessage(content=state.get("question", ""))]
    events: list[dict[str, Any]] = list(state.get("events") or [])

    async def emit(ev):
        events.append({"kind": ev.kind, "message": ev.message, "model": ev.model, "fallback": ev.fallback})

    chunks: list[str] = []
    async for chunk in router.stream(messages, emit=emit, cross_provider=config["configurable"].get("cross_provider"),
                                    cross_enabled=bool(config["configurable"].get("cross_enabled")),
                                    cross_credential=config["configurable"].get("cross_credential"),
                                    cross_settings=config["configurable"].get("cross_settings")):
        chunks.append(chunk)
    raw = "".join(chunks)
    plan = _parse_plan(raw, state, config)
    return {"plan": plan, "events": events, "messages": list(state.get("messages") or []) + [AIMessage(content=raw)]}


def _parse_plan(raw: str, state: GraphState, config: dict[str, Any]) -> dict[str, Any]:
    # Try to extract a JSON object matching PlanSchema; otherwise minimal safe plan.
    text = raw.strip()
    if text.startswith("{"):
        candidate = text
    else:
        start = text.find("{")
        end = text.rfind("}")
        candidate = text[start:end + 1] if start != -1 and end != -1 and end > start else ""
    if candidate:
        try:
            data = json.loads(candidate)
            plan = PlanSchema.model_validate(data)
            return plan.model_dump()
        except Exception:  # noqa: BLE001
            pass
    # Strict JSON-schema fallback failed; produce a read-only plan (no mutating actions).
    return {"plan": raw[:1000] or "Unable to plan", "steps": [], "read_files": [], "searches": [], "edits": [], "commands": []}


async def approval_gate(state: GraphState, config: RunnableConfig) -> dict[str, Any]:
    plan = state.get("plan") or {}
    actions = list(plan.get("edits") or []) + list(plan.get("commands") or [])
    if not actions:
        return {"decision": "approve"}
    payload = {
        "edits": plan.get("edits") or [],
        "commands": plan.get("commands") or [],
        "preview": "\n\n".join(
            f"{edit.get('path', 'file')}\n{_unified_diff(edit.get('path', 'file'), edit.get('old', ''), edit.get('new', ''))}"
            for edit in plan.get("edits") or []
        ),
        "note": "Approve, edit, or reject these changes.",
    }
    decision = interrupt(payload)
    if isinstance(decision, dict):
        decision = decision.get("decision")
    return {"decision": decision or "reject"}


async def tool_executor(state: GraphState, config: RunnableConfig) -> dict[str, Any]:
    sandbox: WorkspaceSandbox = config["configurable"]["sandbox"]
    plan = state.get("plan") or {}
    decision = state.get("decision") or "reject"
    executed: list[dict[str, Any]] = []
    if decision in ("approve", "edit"):
        for edit in plan.get("edits") or []:
            try:
                path = edit["path"]
                old = edit.get("old", "")
                if not sandbox.exists(path):
                    if old:
                        executed.append({"action": "apply_edit", "path": path, "ok": False, "error": "target file does not exist"})
                        continue
                    sandbox.write_text(path, edit["new"])
                    executed.append({"action": "create_file", "path": path, "ok": True})
                    continue
                current = sandbox.read_text(path)
                if old and old in current:
                    updated = current.replace(old, edit["new"], 1)
                    sandbox.write_text(path, updated)
                    executed.append({"action": "apply_edit", "path": path, "ok": True})
                else:
                    executed.append({"action": "apply_edit", "path": path, "ok": False, "error": "target not found or old text is empty"})
            except Exception as exc:  # noqa: BLE001
                executed.append({"action": "apply_edit", "path": edit.get("path"), "ok": False, "error": str(exc)})
        for command in plan.get("commands") or []:
            argv = command.get("argv") or []
            cwd = command.get("cwd") or "."
            result = run_command(sandbox, argv, cwd)
            executed.append({"action": "run_command", "argv": argv, "cwd": cwd, "ok": result.get("ok", True), "result": result})
    return {"executed": executed}


async def synthesizer(state: GraphState, config: RunnableConfig) -> dict[str, Any]:
    plan = state.get("plan") or {}
    executed = state.get("executed") or []
    context = state.get("context") or ""
    mode = state.get("interaction_mode", "text")
    parts: list[str] = []
    if plan.get("plan"):
        parts.append(str(plan["plan"]))
    if executed:
        ok = sum(1 for e in executed if e.get("ok"))
        if mode == "voice":
            parts.append(f"I completed {ok} of {len(executed)} actions.")
        else:
            parts.append(f"Executed {ok} of {len(executed)} actions.")
            for e in executed:
                if e.get("action") == "apply_edit":
                    parts.append(f"- Updated `{e.get('path')}`.")
                elif e.get("action") == "create_file":
                    parts.append(f"- Created `{e.get('path')}`.")
                elif e.get("action") == "run_command":
                    parts.append(f"- Ran `{e.get('argv')}`.")
    if not executed and mode != "voice":
        parts.append("No file changes were made.")
    final_text = "\n\n".join(parts)
    from .voice import voice_output_rules

    spoken = voice_output_rules(final_text, 3) if mode == "voice" else final_text
    return {"final_text": final_text, "spoken_text": spoken}


def build_graph(checkpointer: Any) -> Any:
    builder = StateGraph(GraphState)
    builder.add_node("context_loader", context_loader)
    builder.add_node("planner_agent", planner_agent)
    builder.add_node("approval_gate", approval_gate)
    builder.add_node("tool_executor", tool_executor)
    builder.add_node("synthesizer", synthesizer)
    builder.add_edge(START, "context_loader")
    builder.add_edge("context_loader", "planner_agent")
    builder.add_edge("planner_agent", "approval_gate")
    builder.add_conditional_edges(
        "approval_gate",
        lambda state: "tool_executor" if (state.get("decision") in ("approve", "edit")) else "synthesizer",
    )
    builder.add_edge("tool_executor", "synthesizer")
    builder.add_edge("synthesizer", END)
    return builder.compile(checkpointer=checkpointer)


async def run_turn(
    graph: Any,
    *,
    workspace_path: str,
    question: str,
    lang: str,
    interaction_mode: str,
    provider: str,
    settings: dict[str, Any],
    credential: str | None,
    thread_id: str,
    history: list[dict[str, str]] | None = None,
    active_context: str | None = None,
    model: str | None = None,
    transport=None,
    cross_provider: str | None = None,
    cross_enabled: bool = False,
    cross_credential: str | None = None,
    cross_settings: dict[str, Any] | None = None,
    decision: str | None = None,
    config_override: dict[str, Any] | None = None,
):
    sandbox = WorkspaceSandbox(workspace_path)
    effective_settings = dict(settings or {})
    if model:
        effective_settings["llm.model"] = model
    configurable = {
        "sandbox": sandbox,
        "provider": provider,
        "settings": effective_settings,
        "credential": credential,
        "transport": transport,
        "cross_provider": cross_provider,
        "cross_enabled": cross_enabled,
        "cross_credential": cross_credential,
        "cross_settings": cross_settings or {},
    }
    if config_override:
        configurable.update(config_override)
    cfg = {"configurable": {**configurable, "thread_id": thread_key(workspace_path, thread_id)}, "run_name": "code-voice"}
    initial = {
        "messages": [HumanMessage(content=question)],
        "question": question,
        "history": history or [],
        "active_context": active_context or "",
        "lang": lang,
        "workspace_path": workspace_path,
        "interaction_mode": interaction_mode,
        "provider": provider,
        "events": [],
    }
    if decision is not None:
        inp = Command(resume={"decision": decision})
    else:
        inp = initial
    result = await graph.ainvoke(inp, cfg)
    if not isinstance(result, dict):
        result = {}
    interrupts = result.get("__interrupt__")
    if interrupts:
        first = interrupts[0]
        payload = getattr(first, "value", None)
        if payload is None and isinstance(first, dict):
            payload = first.get("value")
        events = list(result.get("events") or [])
        events.append({
            "kind": "interrupt",
            "message": "Approval required before applying changes or running commands.",
            "payload": payload,
        })
        return {
            "events": events,
            "final_text": "",
            "spoken_text": "",
            "requires_resume": True,
            "interrupt": payload,
        }
    return {
        "events": list(result.get("events") or []),
        "final_text": result.get("final_text") or "",
        "spoken_text": result.get("spoken_text") or "",
        "requires_resume": False,
        "interrupt": None,
    }
