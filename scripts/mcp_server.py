"""Zero-dependency Python stdlib MCP stdio server for the Context Handoff MCP App.

Implements MCP JSON-RPC 2.0 over stdio (newline-delimited UTF-8) plus Antigravity MCP Apps
(SEP-1865) `ui://` resource serving and `aux_pane` + `global` entrypoints.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from pathlib import Path
from typing import Any

# Parse CLI flags BEFORE importing handoff_core so PLUGIN_ROOT / PLUGIN_DATA resolve cleanly
def _bootstrap_env() -> None:
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument("--plugin-root", default="")
    ap.add_argument("--data-dir", default="")
    ap.add_argument("--app-html", default="")
    known, _ = ap.parse_known_args()
    if known.plugin_root and not known.plugin_root.startswith("${"):
        os.environ["PLUGIN_ROOT"] = known.plugin_root
    if known.data_dir and not known.data_dir.startswith("${"):
        os.environ["PLUGIN_DATA"] = known.data_dir
    if known.app_html:
        os.environ["CONTEXT_HANDOFF_APP_HTML"] = known.app_html


_bootstrap_env()
sys.path.insert(0, str(Path(__file__).resolve().parent))

import handoff_core as core  # noqa: E402

APP_URI = "ui://context-handoff/app.html"
APP_MIME = "text/html;profile=mcp-app"
SERVER_INFO = {"name": "context-handoff", "version": "1.0.0"}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "open_context_monitor",
        "title": "Context Handoff",
        "description": (
            "Open the live Context Handoff monitor showing real-time token usage, Soft/Firm "
            "thresholds, cache hit ratio, step pace, compaction history, artifacts, and settings."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversationId": {
                    "type": "string",
                    "description": "Optional conversation ID to focus (defaults to most recently active session).",
                },
            },
            "additionalProperties": False,
        },
        "_meta": {
            "ui": {"resourceUri": APP_URI},
            "com.google.antigravity/ui": {
                "entrypoints": [
                    {"type": "aux_pane", "title": "Context Handoff"},
                    {"type": "global", "title": "Context Handoff"},
                ]
            },
        },
    },
    {
        "name": "app_get_status",
        "title": "Get Live Context Status",
        "description": "App-only live polling endpoint for Context Handoff telemetry.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversationId": {"type": "string"},
                "includeSubagents": {"type": "boolean"},
            },
            "additionalProperties": False,
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "app_save_config",
        "title": "Save Context Handoff Config",
        "description": "App-only endpoint to persist Context Handoff thresholds and toggles.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "softTokens": {"type": "integer"},
                "firmTokens": {"type": "integer"},
                "minGrowthAfterReset": {"type": "integer"},
                "autoContinueAfterCompaction": {"type": "boolean"},
                "enforceFirmOnStop": {"type": "boolean"},
                "conversationId": {"type": "string"},
            },
            "additionalProperties": False,
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "app_read_artifact",
        "title": "Read Handoff Artifact",
        "description": "App-only safe reader for handoff markdown artifacts within a conversation brain folder.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversationId": {"type": "string"},
                "fileName": {"type": "string"},
            },
            "required": ["conversationId", "fileName"],
            "additionalProperties": False,
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "app_build_chain_seed",
        "title": "Build Chained Handoff Seed",
        "description": "App-only endpoint to prepare a deterministic + 8-section seed for launching a new conversation.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversationId": {"type": "string"},
                "cwd": {"type": "string"},
            },
            "required": ["conversationId"],
            "additionalProperties": False,
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
]

RESOURCES: list[dict[str, Any]] = [
    {
        "uri": APP_URI,
        "name": "Context Handoff Monitor",
        "description": "Interactive live context window meter, compaction timeline, and handoff controls.",
        "mimeType": APP_MIME,
        "_meta": {"ui": {"prefersBorder": False}},
    }
]


def _load_app_html() -> str:
    override = os.environ.get("CONTEXT_HANDOFF_APP_HTML")
    candidates = [
        Path(override) if override else None,
        core.PLUGIN_ROOT / "ui" / "app.html",
        Path(__file__).resolve().parent.parent / "ui" / "app.html",
    ]
    for p in candidates:
        if p and p.is_file():
            return p.read_text(encoding="utf-8")
    return "<!doctype html><html><body><p>Context Handoff UI bundle not found at ui/app.html.</p></body></html>"


def _summary_text(snapshot: dict[str, Any]) -> str:
    act = snapshot.get("active")
    if not act:
        return "Context Handoff monitor opened. No active conversation transcripts found yet."
    tok = int(act["latestTokens"])
    win = int(act["window"])
    soft = int(act["softTokens"])
    firm = int(act["firmTokens"])
    stage = act["stage"].upper()
    pace = int(act["pacePerStep"])
    pace_s = f", pace {pace:,} tok/step" if pace > 0 else ""
    return (
        f"Context Handoff [{stage}]: {tok:,} / {win:,} tokens ({act['windowPct']}%) on {act['model']} "
        f"| soft {soft // 1000}k, firm {firm // 1000}k | cache {act['cacheHitPct']}%{pace_s} "
        f"| compactions: {act['compactions']}"
    )


def _safe_artifact_path(conv_id: str, file_name: str) -> Path | None:
    if not conv_id or "/" in conv_id or "\\" in conv_id or ".." in conv_id:
        return None
    if not file_name or "/" in file_name or "\\" in file_name or ".." in file_name:
        return None
    allowed_exact = {"handoff-latest.md", "handoff-messages.md", "handoff-chain-seed.md", "handoff-draft.md"}
    if file_name not in allowed_exact and not core.HANDOFF_ARCHIVE_RE.match(file_name):
        return None
    brain_dir = (core.get_app_data_dir() / "brain" / conv_id).resolve()
    target = (brain_dir / file_name).resolve()
    try:
        target.relative_to(brain_dir)
    except ValueError:
        return None
    return target


def _handle_tool_call(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name == "open_context_monitor":
        cid = str(args.get("conversationId") or "").strip() or None
        snap = core.build_status_snapshot(conversation_id=cid)
        return {
            "content": [{"type": "text", "text": _summary_text(snap)}],
            "structuredContent": snap,
        }

    if name == "app_get_status":
        cid = str(args.get("conversationId") or "").strip() or None
        inc_sub = bool(args.get("includeSubagents", False))
        snap = core.build_status_snapshot(conversation_id=cid, include_subagents=inc_sub)
        return {
            "content": [{"type": "text", "text": _summary_text(snap)}],
            "structuredContent": snap,
        }

    if name == "app_save_config":
        core.save_config_atomic(args)
        cid = str(args.get("conversationId") or "").strip() or None
        snap = core.build_status_snapshot(conversation_id=cid)
        return {
            "content": [{"type": "text", "text": "Saved Context Handoff configuration."}],
            "structuredContent": snap,
        }

    if name == "app_read_artifact":
        cid = str(args.get("conversationId") or "").strip()
        fname = str(args.get("fileName") or "").strip()
        target = _safe_artifact_path(cid, fname)
        if not target or not target.is_file():
            return {
                "isError": True,
                "content": [{"type": "text", "text": f"Artifact not found or not permitted: {fname}"}],
            }
        raw = target.read_text(encoding="utf-8", errors="replace")
        truncated = len(raw) > 200_000
        text = raw[:200_000] + ("\n\n...[truncated at 200 KB]" if truncated else "")
        return {
            "content": [{"type": "text", "text": f"Read {fname} ({len(raw):,} chars)."}],
            "structuredContent": {
                "fileName": fname,
                "path": str(target),
                "chars": len(raw),
                "truncated": truncated,
                "content": text,
            },
        }

    if name == "app_build_chain_seed":
        cid = str(args.get("conversationId") or "").strip()
        if not cid or "/" in cid or "\\" in cid or ".." in cid:
            return {"isError": True, "content": [{"type": "text", "text": "Invalid conversationId."}]}
        brain_dir = core.get_app_data_dir() / "brain" / cid
        tp = brain_dir / ".system_generated" / "logs" / "transcript.jsonl"
        if not tp.is_file():
            return {"isError": True, "content": [{"type": "text", "text": "Transcript not found for conversation."}]}

        # Prefer staged handoff-chain-seed.md if it exists and is newer than handoff-latest.md
        chain_seed_file = brain_dir / "handoff-chain-seed.md"
        latest_file = brain_dir / "handoff-latest.md"
        if chain_seed_file.is_file():
            seed_txt = chain_seed_file.read_text(encoding="utf-8", errors="replace").strip()
            if seed_txt:
                return {
                    "content": [{"type": "text", "text": f"Loaded staged chain seed ({len(seed_txt):,} chars)."}],
                    "structuredContent": {
                        "hasModelHandoff": latest_file.is_file(),
                        "chars": len(seed_txt),
                        "seed": seed_txt,
                    },
                }

        # Synthesize deterministic record (+ handoff-latest.md if present) on demand
        cfg = core.load_config()
        parsed = core.parse_transcript_full(tp, max_commands=int(cfg.get("maxCommands", 12)))
        cwd = str(args.get("cwd") or "")
        git_state = core.collect_git_state(cwd) if cwd else ""
        recorded = core.format_recorded_block(
            parsed, git_state, str(brain_dir), cfg, save_archive=True, include_skill_bodies=True
        )
        prior_num = int(parsed.get("handoffNum") or 0)
        handoff_num = prior_num + 1
        root_conv = parsed.get("rootConversationId") or cid
        lineage_path = brain_dir / "handoff-lineage.json"
        lineage_data = {
            "handoffNum": handoff_num,
            "rootConversationId": root_conv,
            "sourceConversationId": cid,
            "transcriptChain": parsed.get("transcriptChain") or [parsed.get("fullTranscriptPath", "")],
            "userMessages": parsed.get("userMessages") or [],
            "skillsLoaded": [[n, p] for n, p in (parsed.get("skillsLoaded") or [])],
            "approvedPlan": parsed.get("approvedPlan") or "",
            "approvedPlanPath": parsed.get("approvedPlanPath") or "",
            "taskList": parsed.get("taskList") or [],
            "earlierHandoffs": core._find_earlier_handoffs(str(brain_dir), parsed.get("earlierHandoffs")),
            "createdAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
        }
        lineage_path.write_text(json.dumps(lineage_data, indent=2, ensure_ascii=False), encoding="utf-8")

        model_handoff = latest_file.read_text(encoding="utf-8", errors="replace").strip() if latest_file.is_file() else ""
        now_utc = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
        cur_tokens = int(parsed.get("latestTokens") or 0)
        tail_block = (
            f"\n\n---\n\n## The Handoff (written by the previous context)\n\n{model_handoff}\n"
            if model_handoff
            else "\n\n---\n\nContinue seamlessly from the verbatim user messages, plan, task checklist, and last reply above. Confirm briefly where things stand and pick up the next step.\n"
        )
        seed_txt = (
            f"<!-- handoff-lineage: {lineage_path} -->\n"
            f"This session continues earlier work from a Context Handoff UI transfer.\n"
            f"- Root conversation: `{root_conv}` | Source: `{cid}`\n"
            f"- Handoff #{handoff_num}, created {now_utc} at ~{cur_tokens:,} tokens ({cur_tokens // 1000}k)\n\n"
            f"You are the same assistant continuing the same work for the same user.\n\n"
            f"{recorded}{tail_block}"
        )
        return {
            "content": [{"type": "text", "text": f"Built chain seed ({len(seed_txt):,} chars)."}],
            "structuredContent": {
                "hasModelHandoff": bool(model_handoff),
                "chars": len(seed_txt),
                "seed": seed_txt,
            },
        }

    return {
        "isError": True,
        "content": [{"type": "text", "text": f"Unknown tool: {name}"}],
    }


def handle_message(msg: dict[str, Any]) -> dict[str, Any] | None:
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    # Notifications have no id -> no response
    if msg_id is None:
        return None

    try:
        if method == "initialize":
            proto = str(params.get("protocolVersion") or "2025-03-26")
            result = {
                "protocolVersion": proto,
                "capabilities": {
                    "tools": {"listChanged": False},
                    "resources": {"subscribe": False, "listChanged": False},
                },
                "serverInfo": SERVER_INFO,
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            result = _handle_tool_call(tname, targs)
        elif method == "resources/list":
            result = {"resources": RESOURCES}
        elif method == "resources/read":
            uri = str(params.get("uri") or "")
            if uri != APP_URI:
                return {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "error": {"code": -32002, "message": f"Resource not found: {uri}"},
                }
            result = {
                "contents": [
                    {
                        "uri": APP_URI,
                        "mimeType": APP_MIME,
                        "text": _load_app_html(),
                        "_meta": {"ui": {"prefersBorder": False}},
                    }
                ]
            }
        else:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            }
        return {"jsonrpc": "2.0", "id": msg_id, "result": result}
    except Exception as exc:
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "error": {"code": -32603, "message": str(exc)},
        }


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if not isinstance(msg, dict):
            continue
        resp = handle_message(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=True) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
