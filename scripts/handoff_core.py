"""Shared O(1) live-metric reader, full transcript/lineage parser, git collector,
and deterministic record formatter for the Antigravity context-handoff plugin.

Stdlib-only Python. Designed to fail open cleanly on every error path.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import statistics
import subprocess
import time
import urllib.request
from pathlib import Path
from typing import Any

def _default_app_data_dir() -> Path:
    env_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "antigravity"


PLUGIN_ROOT = Path(os.environ.get("PLUGIN_ROOT") or Path(__file__).resolve().parent.parent)
DATA_DIR = Path(os.environ.get("PLUGIN_DATA") or (_default_app_data_dir() / "plugin_data" / "context-handoff"))
CONFIG_PATH = PLUGIN_ROOT / "config.json"

DEFAULT_CONFIG: dict[str, Any] = {
    "softTokens": 300000,
    "firmTokens": 450000,
    "minGrowthAfterReset": 40000,
    "softWindowRatio": 0.60,
    "firmWindowRatio": 0.80,
    "compactionDropRatio": 0.60,
    "compactionMinBefore": 80000,
    "skipSubagentsForNotices": True,
    "recoverSubagentsAfterCompaction": True,
    "autoContinueAfterCompaction": True,
    "enforceFirmOnStop": True,
    "maxUserMessagesChars": 12000,
    "maxSingleMessageChars": 2000,
    "maxSkillChars": 40000,
    "maxPlanChars": 8000,
    "maxCommands": 12,
    "minPaceSteps": 10,
    "paceWindow": 20,
    "stateTtlDays": 30,
    "defaultUnknownModelWindow": 200000,
    "modelWindows": {
        "gemini": 1000000,
        "neon": 1000000,
        "hydrogen": 1000000,
        "1m": 1000000,
        "claude": 200000,
        "sonnet": 200000,
        "opus": 200000,
    },
}

USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.S)
EXIT_CODE_RE = re.compile(r"Command exited with code\s+(-?\d+)")
LINEAGE_MARKER_RE = re.compile(r"<!--\s*handoff-lineage:\s*(.+?)\s*-->")
SUBAGENT_ID_RE = re.compile(r'"conversationId"\s*:\s*"([0-9a-f-]{16,})"', re.I)
TASK_ID_RE = re.compile(r"(?:TaskId|task[_\s]?id)\s*[:=]\s*[\"']?([a-zA-Z0-9._-]{4,})[\"']?", re.I)
HANDOFF_ARCHIVE_RE = re.compile(r"^handoff-(\d+)\.md$", re.I)
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}

REQUIRED_HANDOFF_SECTIONS = [
    ("Goal", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?goal\b")),
    ("Status", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?status\b")),
    ("Decisions", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?decisions?\b")),
    ("Outputs", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?outputs?\b")),
    ("Verification", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?verification\b")),
    ("Open questions", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?open\s+questions?\b")),
    ("Gotchas", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?gotchas?\b")),
    ("Next step", re.compile(r"(?im)^#{1,4}\s*(?:\d+\.?\s*)?next\s+steps?\b")),
]


def load_config() -> dict[str, Any]:
    cfg = dict(DEFAULT_CONFIG)
    try:
        if CONFIG_PATH.exists():
            loaded = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                cfg.update(loaded)
    except Exception:
        pass
    return cfg


def ensure_data_dir() -> Path:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    return DATA_DIR


def get_app_data_dir() -> Path:
    env_dir = os.environ.get("ANTIGRAVITY_APP_DATA_DIR")
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "antigravity"


def state_path_for(conv_id: str) -> Path:
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in (conv_id or "default"))
    return ensure_data_dir() / f"state-{safe}.json"


def load_state(conv_id: str) -> dict[str, Any]:
    p = state_path_for(conv_id)
    try:
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {
        "lastTokens": 0,
        "startTokens": 0,
        "peakTokens": 0,
        "softNotified": False,
        "firmNotified": False,
        "stopEnforced": False,
        "compactions": 0,
        "isSubagent": None,
        "lastStepIndex": -1,
        "lastCheckpointStep": -1,
        "awaitingPostCompactTokens": False,
        "pendingUserBanner": "",
    }


def save_state_atomic(conv_id: str, state: dict[str, Any]) -> None:
    try:
        p = state_path_for(conv_id)
        tmp = p.with_suffix(f".tmp.{os.getpid()}")
        tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
        os.replace(tmp, p)
    except Exception:
        pass


def prune_old_states(ttl_days: int = 30) -> None:
    try:
        cutoff = time.time() - max(1, ttl_days) * 86400
        for p in ensure_data_dir().glob("state-*.json"):
            try:
                if p.stat().st_mtime < cutoff:
                    p.unlink()
            except Exception:
                pass
    except Exception:
        pass


def log_telemetry(event: dict[str, Any]) -> None:
    try:
        d = ensure_data_dir()
        stats = d / "context-stats.jsonl"
        # Rotate past 2 MB
        if stats.exists() and stats.stat().st_size > 2_000_000:
            rot = d / "context-stats.prev.jsonl"
            try:
                os.replace(stats, rot)
            except Exception:
                pass
        rec = {"ts": dt.datetime.now(dt.timezone.utc).isoformat(), **event}
        with stats.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def _decode_arg(val: Any) -> Any:
    if not isinstance(val, str):
        return val
    s = val.strip()
    if (
        (s.startswith('"') and s.endswith('"'))
        or (s.startswith("[") and s.endswith("]"))
        or (s.startswith("{") and s.endswith("}"))
    ):
        try:
            return json.loads(s)
        except Exception:
            return val
    # Handle truncated JSON-quoted string (leading quote without closing quote)
    if s.startswith('"') and len(s) > 1:
        return s[1:].replace('\\"', '"').replace("\\\\", "\\")
    return val


def _extract_user_text(raw: str) -> str:
    if not raw:
        return ""
    m = USER_REQ_RE.search(raw)
    return (m.group(1) if m else raw).strip()


def _norm_path_key(p: str) -> str:
    norm = p.replace("\\", "/")
    return norm.lower() if os.name == "nt" else norm


def validate_handoff_sections(text: str) -> list[str]:
    missing = []
    for label, rx in REQUIRED_HANDOFF_SECTIONS:
        if not rx.search(text):
            missing.append(label)
    return missing


def infer_model_window(model_name: str, cfg: dict[str, Any]) -> int:
    m = (model_name or "").lower()
    mapping = cfg.get("modelWindows") or DEFAULT_CONFIG["modelWindows"]
    # Explicit 1M markers take priority over shorter family names (e.g. claude-opus-1m)
    if "1m" in m:
        return 1_000_000
    for key, val in mapping.items():
        if key.lower() in m:
            return int(val)
    return int(cfg.get("defaultUnknownModelWindow", 200_000))


def resolve_thresholds(model_name: str, cfg: dict[str, Any]) -> tuple[int, int, int]:
    window = infer_model_window(model_name, cfg)
    soft = min(int(cfg["softTokens"]), int(window * float(cfg["softWindowRatio"])))
    firm = min(int(cfg["firmTokens"]), int(window * float(cfg["firmWindowRatio"])))
    if firm <= soft + 20_000:
        firm = min(window - 20_000, soft + 50_000)
    return soft, firm, window


def get_conversation_info(conversation_id: str) -> dict[str, Any] | None:
    addr = os.environ.get("ANTIGRAVITY_LS_ADDRESS")
    csrf = os.environ.get("ANTIGRAVITY_CSRF_TOKEN")
    if not addr or not csrf or not conversation_id:
        return None
    url = f"http://{addr}/product.v1.ConversationService/GetConversation"
    body = json.dumps({"conversationId": conversation_id}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def is_subagent_from_env() -> bool | None:
    raw = os.environ.get("ANTIGRAVITY_SOURCE_METADATA")
    if not raw:
        return None
    try:
        d = json.loads(raw)
        cid = d.get("conversationId") or ""
        root = d.get("rootConversationId") or ""
        if cid and root:
            return cid != root
    except Exception:
        pass
    return None


def _read_head_lines(path: Path, max_bytes: int = 32768) -> list[str]:
    try:
        with path.open("rb") as f:
            chunk = f.read(max_bytes)
        text = chunk.decode("utf-8", errors="replace")
        lines = text.splitlines()
        # Drop potentially partial final line if file is larger than max_bytes
        if path.stat().st_size > max_bytes and lines:
            lines = lines[:-1]
        return lines
    except Exception:
        return []


def _read_tail_lines(path: Path, max_bytes: int = 131072) -> list[str]:
    try:
        size = path.stat().st_size
        with path.open("rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
                chunk = f.read(max_bytes)
                text = chunk.decode("utf-8", errors="replace")
                lines = text.splitlines()
                return lines[1:] if len(lines) > 1 else lines
            return f.read().decode("utf-8", errors="replace").splitlines()
    except Exception:
        return []


def is_subagent_conversation(conversation_id: str, transcript_path: str | Path | None = None) -> bool | None:
    env_sub = is_subagent_from_env()
    if env_sub is not None:
        return env_sub
    info = get_conversation_info(conversation_id)
    if info:
        meta = (info.get("conversation") or {}).get("metadata") or {}
        parent = meta.get("parentConversationId") or ""
        return bool(parent.strip())
    if transcript_path:
        tp = Path(transcript_path)
        if tp.exists():
            first_type = None
            has_user_explicit = False
            for line in _read_head_lines(tp, 65536):
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if first_type is None:
                    first_type = (d.get("type"), d.get("source"))
                if d.get("type") == "USER_INPUT" and d.get("source") == "USER_EXPLICIT":
                    has_user_explicit = True
                    break
            if has_user_explicit:
                return False
            if first_type == ("SYSTEM_MESSAGE", "SYSTEM"):
                return True
    return None


def read_live_metrics(transcript_path: str | Path, need_baseline: bool = False) -> dict[str, Any]:
    """O(1) tail-seek live context metrics for PreInvocation and Stop hooks.

    Reads only the last ~128 KB (plus first ~32 KB when baseline/state recovery is needed),
    avoiding full-file & transcript_full.jsonl scans on every model invocation.
    """
    tp = Path(transcript_path)
    out: dict[str, Any] = {
        "latestTokens": 0,
        "latestInput": 0,
        "latestCached": 0,
        "latestOutput": 0,
        "latestStepIndex": -1,
        "model": "",
        "pacePerStep": 0,
        "baselineTokens": 0,
        "sawSoftNotice": False,
        "sawFirmNotice": False,
        "sawCompactMarker": False,
        "latestCheckpointStep": -1,
        "checkpointTokensBefore": 0,
        "lastReplyHasState": False,
        "lastReply": "",
    }
    if not tp.exists():
        return out

    tail_series: list[dict[str, Any]] = []
    for line in _read_tail_lines(tp, 131072):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        etype = str(d.get("type") or "")
        sidx = int(d.get("step_index") if d.get("step_index") is not None else -1)
        if etype == "CHECKPOINT" or "compact" in etype.lower():
            out["sawCompactMarker"] = True
            if sidx >= out["latestCheckpointStep"]:
                out["latestCheckpointStep"] = sidx
                ckpt_tok = int(d.get("input_tokens") or 0) + int(d.get("cache_read_tokens") or 0)
                if ckpt_tok > 0:
                    out["checkpointTokensBefore"] = ckpt_tok
        if etype == "SYSTEM_MESSAGE":
            c = str(d.get("content") or "")
            if "[CONTEXT NOTICE" in c and "SOFT THRESHOLD" in c:
                out["sawSoftNotice"] = True
            if "[CONTEXT NOTICE" in c and "FIRM THRESHOLD" in c:
                out["sawFirmNotice"] = True
        elif etype == "PLANNER_RESPONSE":
            inp = int(d.get("input_tokens") or 0)
            cache = int(d.get("cache_read_tokens") or 0)
            out_tok = int(d.get("output_tokens") or 0)
            tot = inp + cache
            m = d.get("model") or out["model"]
            if m:
                out["model"] = m
            if tot > 0:
                tail_series.append({"total": tot, "input": inp, "cached": cache, "output": out_tok, "step": sidx})
                out["latestTokens"] = tot
                out["latestInput"] = inp
                out["latestCached"] = cache
                out["latestOutput"] = out_tok
                out["latestStepIndex"] = sidx
            vis = (d.get("content") or "").strip()
            if vis:
                out["lastReply"] = vis
                out["lastReplyHasState"] = bool(re.search(r"(?m)^STATE\b", vis))

    # Measure recent median pace over last 20 steps; only report once >=10 step deltas exist
    # (prevents noisy step estimates early in a session).
    recent = tail_series[-20:]
    deltas = [b["total"] - a["total"] for a, b in zip(recent, recent[1:]) if 0 < (b["total"] - a["total"]) < 80000]
    if len(deltas) >= 10:
        out["pacePerStep"] = int(statistics.median(deltas))

    if need_baseline:
        # Find true baseline: first PLANNER_RESPONSE after latest CHECKPOINT or compaction drop in tail,
        # else first PLANNER_RESPONSE at head of transcript.
        if out["latestCheckpointStep"] >= 0:
            for item in tail_series:
                if item["step"] > out["latestCheckpointStep"]:
                    out["baselineTokens"] = item["total"]
                    break
        if out["baselineTokens"] == 0:
            for a, b in zip(tail_series, tail_series[1:]):
                if a["total"] >= 80000 and b["total"] <= int(a["total"] * 0.60):
                    out["baselineTokens"] = b["total"]
        if out["baselineTokens"] == 0:
            for line in _read_head_lines(tp, 65536):
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if d.get("type") == "PLANNER_RESPONSE":
                    t = int(d.get("input_tokens") or 0) + int(d.get("cache_read_tokens") or 0)
                    if t > 0:
                        out["baselineTokens"] = t
                        break
        if out["baselineTokens"] == 0 and tail_series:
            out["baselineTokens"] = tail_series[0]["total"]

    return out


def _load_full_entries(full_path: Path, needed_steps: set[int]) -> dict[int, dict[str, Any]]:
    if not needed_steps or not full_path.exists():
        return {}
    out: dict[int, dict[str, Any]] = {}
    try:
        with full_path.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                si = d.get("step_index")
                if si in needed_steps:
                    out[si] = d
                    if len(out) == len(needed_steps):
                        break
    except Exception:
        pass
    return out


def _load_prior_lineage(first_user_text: str) -> dict[str, Any] | None:
    m = LINEAGE_MARKER_RE.search(first_user_text or "")
    if not m:
        return None
    lp = Path(m.group(1).strip())
    if not lp.exists():
        return None
    try:
        data = json.loads(lp.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def parse_transcript_full(transcript_path: str | Path, max_commands: int = 12) -> dict[str, Any]:
    """Full deterministic transcript parser (run ONLY on compaction recovery or handoff)."""
    tp = Path(transcript_path)
    full_path = tp.parent / "transcript_full.jsonl"
    result: dict[str, Any] = {
        "transcriptPath": str(tp),
        "fullTranscriptPath": str(full_path if full_path.exists() else tp),
        "transcriptChain": [str(full_path if full_path.exists() else tp)],
        "handoffNum": 0,
        "rootConversationId": "",
        "tokenSeries": [],
        "latestTokens": 0,
        "latestInput": 0,
        "latestCached": 0,
        "latestOutput": 0,
        "peakTokens": 0,
        "model": "",
        "pacePerStep": 0,
        "userMessages": [],
        "filesEdited": [],
        "filesRead": [],
        "skillsLoaded": [],
        "commands": [],
        "taskList": [],
        "approvedPlan": "",
        "approvedPlanPath": "",
        "wakeups": [],
        "backgroundTasks": [],
        "earlierHandoffs": [],
        "subagents": [],
        "lastReply": "",
    }
    if not tp.exists():
        return result

    entries: list[dict[str, Any]] = []
    truncated_steps: set[int] = set()
    try:
        with tp.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                entries.append(d)
                tfields = d.get("truncated_fields") or []
                si = d.get("step_index")
                if not isinstance(si, int):
                    continue
                if d.get("type") == "USER_INPUT" and d.get("source") == "USER_EXPLICIT" and "content" in tfields:
                    truncated_steps.add(si)
                elif d.get("type") == "PLANNER_RESPONSE" and "tool_calls" in tfields:
                    truncated_steps.add(si)
    except Exception:
        return result

    full_map = _load_full_entries(full_path, truncated_steps)

    files_edited: list[str] = []
    files_edited_keys: set[str] = set()
    files_read: list[str] = []
    files_read_keys: set[str] = set()
    skills_loaded: list[tuple[str, str]] = []
    skills_keys: set[str] = set()
    commands: list[dict[str, Any]] = []
    subagents: list[dict[str, str]] = []
    wakeups: list[dict[str, Any]] = []
    background_tasks: list[dict[str, Any]] = []
    killed_task_ids: set[str] = set()

    pending_tools: list[tuple[str, int]] = []  # (tool_name, index_in_list)
    first_user_seen = False

    def _cap_tasks(items: list[dict[str, str]], limit: int = 30) -> list[dict[str, str]]:
        if items and all(t.get("status") in ("done", "skipped") for t in items):
            return []
        if len(items) <= limit:
            return items
        # Drop oldest finished items first so active/pending tasks survive
        trimmed = list(items)
        while len(trimmed) > limit:
            done_idx = next((i for i, t in enumerate(trimmed) if t.get("status") in ("done", "skipped")), 0)
            trimmed.pop(done_idx)
        return trimmed

    for d in entries:
        etype = d.get("type")
        source = d.get("source")
        si = d.get("step_index")
        resolved = full_map.get(si) or d

        if etype == "USER_INPUT" and source == "USER_EXPLICIT":
            txt = _extract_user_text(resolved.get("content") or "")
            if not txt:
                continue
            if not first_user_seen:
                first_user_seen = True
                lineage = _load_prior_lineage(txt)
                if lineage:
                    # Multi-hop lineage restoration: keep prior verbatim messages, plan, tasks, skills, and chain
                    result["handoffNum"] = int(lineage.get("handoffNum") or 1)
                    result["rootConversationId"] = str(lineage.get("rootConversationId") or "")
                    for prev_tp in lineage.get("transcriptChain") or []:
                        if prev_tp not in result["transcriptChain"]:
                            result["transcriptChain"].insert(-1, prev_tp)
                    for prev_m in lineage.get("userMessages") or []:
                        if isinstance(prev_m, dict) and prev_m.get("text"):
                            result["userMessages"].append(prev_m)
                    for prev_sk in lineage.get("skillsLoaded") or []:
                        if isinstance(prev_sk, list) and len(prev_sk) == 2:
                            sk_name, sk_path = str(prev_sk[0]), str(prev_sk[1])
                            if sk_name.lower() != "handoff" and sk_name.lower() not in skills_keys:
                                skills_keys.add(sk_name.lower())
                                skills_loaded.append((sk_name, sk_path))
                    if isinstance(lineage.get("approvedPlan"), str) and lineage["approvedPlan"].strip():
                        result["approvedPlan"] = lineage["approvedPlan"].strip()
                        result["approvedPlanPath"] = str(lineage.get("approvedPlanPath") or "")
                    if isinstance(lineage.get("taskList"), list):
                        result["taskList"] = _cap_tasks(
                            [
                                {"status": str(t.get("status", "")), "title": str(t.get("title", ""))}
                                for t in lineage["taskList"]
                                if isinstance(t, dict) and t.get("title")
                            ]
                        )
                    for eh in lineage.get("earlierHandoffs") or []:
                        if isinstance(eh, str) and eh and eh not in result["earlierHandoffs"]:
                            result["earlierHandoffs"].append(eh)
                    # Do NOT treat the seed itself as a user message
                    continue
            result["userMessages"].append({"step": si, "text": txt})

        elif etype == "PLANNER_RESPONSE":
            inp = int(d.get("input_tokens") or 0)
            cache = int(d.get("cache_read_tokens") or 0)
            out_tok = int(d.get("output_tokens") or 0)
            tot = inp + cache
            model = d.get("model") or result["model"]
            if model:
                result["model"] = model
            if tot > 0:
                result["tokenSeries"].append(
                    {"step": si, "total": tot, "input": inp, "cached": cache, "output": out_tok, "model": model}
                )
                result["latestTokens"] = tot
                result["latestInput"] = inp
                result["latestCached"] = cache
                result["latestOutput"] = out_tok
                if tot > result["peakTokens"]:
                    result["peakTokens"] = tot

            vis = (d.get("content") or "").strip()
            if vis:
                result["lastReply"] = vis

            pending_tools = []
            for tc in (resolved.get("tool_calls") or []):
                name = tc.get("name") or ""
                args = tc.get("args") or {}

                if name in ("edit_file", "write_file"):
                    path = _decode_arg(args.get("Path"))
                    if isinstance(path, str) and path:
                        key = _norm_path_key(path)
                        if key not in files_edited_keys:
                            files_edited_keys.add(key)
                            files_edited.append(path)
                        # Detect approved/executable plan artifacts (ArtifactMetadata.RequestFeedback or implementation_plan.md)
                        meta = _decode_arg(args.get("ArtifactMetadata"))
                        is_plan = (
                            (isinstance(meta, dict) and bool(meta.get("RequestFeedback")))
                            or Path(path).name.lower() == "implementation_plan.md"
                        )
                        if is_plan:
                            result["approvedPlanPath"] = path
                            content = _decode_arg(args.get("Content"))
                            if isinstance(content, str) and content.strip():
                                result["approvedPlan"] = content.strip()
                    pending_tools.append((name, -1))

                elif name == "read_file":
                    path = _decode_arg(args.get("Path"))
                    if isinstance(path, str) and path:
                        norm = path.replace("\\", "/")
                        if norm.lower().endswith("/skill.md"):
                            sk_name = Path(path).parent.name
                            if sk_name.lower() != "handoff" and sk_name.lower() not in skills_keys:
                                skills_keys.add(sk_name.lower())
                                skills_loaded.append((sk_name, path))
                        else:
                            key = _norm_path_key(path)
                            if key not in files_read_keys:
                                files_read_keys.add(key)
                                files_read.append(path)
                    pending_tools.append((name, -1))

                elif name == "update_steps":
                    steps = _decode_arg(args.get("steps"))
                    if isinstance(steps, list):
                        cleaned = [
                            {"status": str(s.get("status", "")), "title": str(s.get("title", ""))}
                            for s in steps
                            if isinstance(s, dict) and s.get("title")
                        ]
                        result["taskList"] = _cap_tasks(cleaned)
                    pending_tools.append((name, -1))

                elif name == "run_command":
                    cmd = _decode_arg(args.get("CommandLine")) or ""
                    summary = _decode_arg(args.get("toolSummary")) or ""
                    is_daemon = bool(_decode_arg(args.get("IsDaemon")))
                    commands.append(
                        {
                            "summary": str(summary)[:100],
                            "command": str(cmd).replace("\n", " ")[:180],
                            "exitCode": None,
                        }
                    )
                    if is_daemon:
                        background_tasks.append(
                            {
                                "id": "",
                                "summary": str(summary)[:100] or "background command",
                                "command": str(cmd).replace("\n", " ")[:180],
                            }
                        )
                        pending_tools.append(("run_command_daemon", len(background_tasks) - 1))
                    else:
                        pending_tools.append(("run_command", len(commands) - 1))

                elif name == "schedule":
                    cron = str(_decode_arg(args.get("CronExpression")) or "")
                    dur = _decode_arg(args.get("DurationSeconds"))
                    prompt = str(_decode_arg(args.get("Prompt")) or "").replace("\n", " ")[:240]
                    is_daemon = bool(_decode_arg(args.get("IsDaemon")))
                    kind = "recurring" if cron else "once"
                    when = cron if cron else f"{dur}s"
                    wakeups.append({"id": "", "kind": kind, "when": when, "daemon": is_daemon, "prompt": prompt})
                    pending_tools.append(("schedule", len(wakeups) - 1))

                elif name == "manage_task":
                    action = str(_decode_arg(args.get("Action")) or "").lower()
                    tid = str(_decode_arg(args.get("TaskId")) or "")
                    if action == "kill" and tid:
                        killed_task_ids.add(tid)
                    pending_tools.append((name, -1))

                elif name == "invoke_subagent":
                    role = str(_decode_arg(args.get("Role")) or "")
                    tname = str(_decode_arg(args.get("TypeName")) or "")
                    subagents.append({"role": role, "type": tname, "id": ""})
                    pending_tools.append(("invoke_subagent", len(subagents) - 1))

                elif name == "ask_question":
                    pending_tools.append(("ask_question", -1))

                else:
                    pending_tools.append((name, -1))

        elif etype == "GENERIC" and pending_tools:
            tool_name, idx = pending_tools.pop(0)
            content = str(d.get("content") or "")
            if tool_name == "run_command" and idx >= 0:
                m = EXIT_CODE_RE.search(content)
                if m:
                    commands[idx]["exitCode"] = int(m.group(1))
            elif tool_name == "run_command_daemon" and idx >= 0:
                m = TASK_ID_RE.search(content)
                if m:
                    background_tasks[idx]["id"] = m.group(1)
            elif tool_name == "schedule" and idx >= 0:
                m = TASK_ID_RE.search(content)
                if m:
                    wakeups[idx]["id"] = m.group(1)
            elif tool_name == "invoke_subagent" and idx >= 0:
                m = SUBAGENT_ID_RE.search(content)
                if m:
                    subagents[idx]["id"] = m.group(1)
            elif tool_name == "ask_question" and content.strip():
                ans = content.strip()
                ans = re.sub(r"^(?:Created At|Completed At):[^\n]*\n?", "", ans, flags=re.M).strip()
                if ans:
                    result["userMessages"].append({"step": si, "text": f"(answering ask_question) {ans}"})

    # Prefer latest on-disk text for approvedPlan if the artifact file still exists
    if result["approvedPlanPath"]:
        try:
            pp = Path(result["approvedPlanPath"])
            if pp.exists():
                disk_plan = pp.read_text(encoding="utf-8", errors="replace").strip()
                if disk_plan:
                    result["approvedPlan"] = disk_plan
        except Exception:
            pass

    recent = result["tokenSeries"][-20:]
    deltas = [b["total"] - a["total"] for a, b in zip(recent, recent[1:]) if 0 < (b["total"] - a["total"]) < 80000]
    if len(deltas) >= 10:
        result["pacePerStep"] = int(statistics.median(deltas))

    result["filesEdited"] = files_edited
    result["filesRead"] = files_read
    result["skillsLoaded"] = skills_loaded
    result["commands"] = commands[-max_commands:]
    result["subagents"] = subagents[-8:]
    result["wakeups"] = [w for w in wakeups if not (w["id"] and w["id"] in killed_task_ids)][-8:]
    result["backgroundTasks"] = [b for b in background_tasks if not (b["id"] and b["id"] in killed_task_ids)][-8:]
    return result


def collect_git_state(workspace_dir: str | None) -> str:
    if not workspace_dir or not os.path.isdir(workspace_dir):
        return ""
    try:
        st = subprocess.run(
            ["git", "status", "--short", "--branch"],
            cwd=workspace_dir,
            capture_output=True,
            text=True,
            timeout=3,
        )
        if st.returncode != 0:
            return ""
        lg = subprocess.run(
            ["git", "log", "--oneline", "-5"],
            cwd=workspace_dir,
            capture_output=True,
            text=True,
            timeout=3,
        )
        status_lines = [l[:200] for l in st.stdout.splitlines()[:25]]
        log_lines = [l[:200] for l in (lg.stdout.splitlines()[:5] if lg.returncode == 0 else [])]
        parts = []
        if status_lines:
            parts.append("\n".join(status_lines))
        if log_lines:
            parts.append("Recent commits:\n" + "\n".join(log_lines))
        return "\n".join(parts).strip()
    except Exception:
        return ""


def _find_session_artifacts(artifact_dir: str | None) -> list[str]:
    if not artifact_dir or not os.path.isdir(artifact_dir):
        return []
    found = []
    try:
        for entry in sorted(Path(artifact_dir).iterdir()):
            if not entry.is_file() or entry.name.startswith("."):
                continue
            if entry.suffix.lower() not in (".md", ".txt", ".json"):
                continue
            # Exclude our own handoff plumbing files so real plans/specs aren't crowded out
            if entry.name.startswith("handoff-"):
                continue
            found.append(str(entry))
    except Exception:
        pass
    return found[:12]


def _find_uploaded_images(artifact_dir: str | None, limit: int = 6) -> list[dict[str, Any]]:
    if not artifact_dir:
        return []
    up = Path(artifact_dir) / ".user_uploaded"
    if not up.is_dir():
        return []
    found: list[dict[str, Any]] = []
    try:
        entries = [e for e in up.iterdir() if e.is_file() and e.suffix.lower() in IMAGE_EXTS]
        entries.sort(key=lambda p: p.stat().st_mtime)
        for e in entries[-limit:]:
            found.append({"name": e.name, "path": str(e), "bytes": e.stat().st_size})
    except Exception:
        pass
    return found


def _find_earlier_handoffs(artifact_dir: str | None, prior_list: list[str] | None = None, limit: int = 6) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for p in (prior_list or []):
        k = _norm_path_key(p)
        if k not in seen:
            seen.add(k)
            out.append(p)
    if artifact_dir and os.path.isdir(artifact_dir):
        try:
            numbered: list[tuple[int, str]] = []
            for entry in Path(artifact_dir).iterdir():
                if entry.is_file():
                    m = HANDOFF_ARCHIVE_RE.match(entry.name)
                    if m:
                        numbered.append((int(m.group(1)), str(entry)))
            numbered.sort(key=lambda x: x[0])
            for _, p in numbered:
                k = _norm_path_key(p)
                if k not in seen:
                    seen.add(k)
                    out.append(p)
        except Exception:
            pass
    return out[-limit:]


def format_recorded_block(
    parsed: dict[str, Any],
    git_state: str,
    artifact_dir: str | None,
    cfg: dict[str, Any],
    save_archive: bool = True,
    include_skill_bodies: bool = False,
) -> str:
    msgs = parsed.get("userMessages") or []
    archive_path = ""
    if save_archive and artifact_dir and msgs:
        try:
            adir = Path(artifact_dir)
            adir.mkdir(parents=True, exist_ok=True)
            mp = adir / "handoff-messages.md"
            lines = ["# Verbatim User Messages (Full Session Chain Archive)\n"]
            for i, m in enumerate(msgs, 1):
                lines.append(f"## Message {i} (step {m.get('step')})\n\n{m['text']}\n")
            mp.write_text("\n".join(lines), encoding="utf-8")
            archive_path = str(mp)
        except Exception:
            pass

    max_total = int(cfg.get("maxUserMessagesChars", 12000))
    max_single = int(cfg.get("maxSingleMessageChars", 2000))

    formatted_msgs: list[tuple[int, str]] = []
    omitted = 0
    if msgs:
        def clip(t: str) -> str:
            return t if len(t) <= max_single else t[:max_single] + " ...[truncated; full text in archive]"

        first_txt = clip(msgs[0]["text"])
        used = len(first_txt)
        tail: list[tuple[int, str]] = []
        for idx in range(len(msgs) - 1, 0, -1):
            c = clip(msgs[idx]["text"])
            if used + len(c) > max_total:
                omitted = idx
                break
            tail.append((idx + 1, c))
            used += len(c)
        tail.reverse()
        formatted_msgs.append((1, first_txt))
        formatted_msgs.extend(tail)

    sections: list[str] = []
    sections.append(
        "### How to read this deterministic record\n"
        "- **The user's messages below are their exact words.** Where anything in a compaction summary or handoff disagrees with them, the user's words win; where two user messages disagree, the later one wins.\n"
        "- **Sections marked recorded were captured by code** directly from the session transcript and git — exact as of capture, not model memory.\n"
        "- **Any handoff or summary below is the previous context's best understanding, not ground truth.** Verify anything marked unverified before building on it; do not recap this wrapper to the user."
    )

    if parsed.get("skillsLoaded"):
        if include_skill_bodies:
            max_skill_chars = int(cfg.get("maxSkillChars", 40000))
            carried_bodies: list[str] = []
            overflow_names: list[str] = []
            used_chars = 0
            for name, spath in parsed["skillsLoaded"]:
                body = ""
                try:
                    p = Path(spath)
                    if p.is_file():
                        body = p.read_text(encoding="utf-8", errors="replace").strip()
                except Exception:
                    body = ""
                if body and used_chars + len(body) <= max_skill_chars:
                    carried_bodies.append(f"#### `{name}` (`{spath}`)\n{body}")
                    used_chars += len(body)
                else:
                    overflow_names.append(f"- `{name}` (`{spath}`)")
            sk_parts = []
            if carried_bodies:
                sk_parts.append(
                    "Loaded earlier in this session and still in force (follow wherever the work calls for them):\n\n"
                    + "\n\n".join(carried_bodies)
                )
            if overflow_names:
                sk_parts.append("Additional loaded skills (re-read via `read_file` if needed):\n" + "\n".join(overflow_names))
            if sk_parts:
                sections.append("### Skills Still in Use (recorded)\n" + "\n\n".join(sk_parts))
        else:
            sk = "\n".join(f"- `{name}` (`{path}`)" for name, path in parsed["skillsLoaded"])
            sections.append(f"### Skills Loaded Earlier (recorded — re-read `SKILL.md` if still active)\n{sk}")

    if formatted_msgs:
        hdr = "### Verbatim User Messages, Oldest First (recorded)"
        if archive_path:
            hdr += f"\nFull archive: `{archive_path}`"
        if omitted:
            hdr += f" *(first message + latest {len(formatted_msgs) - 1}; {omitted} middle message(s) omitted here, full text in archive)*"
        # Indent subsequent lines so no line inside a user prompt can forge a record heading
        body = "\n".join(f"{n}. {t.replace(chr(10), chr(10) + '   ')}" for n, t in formatted_msgs)
        sections.append(f"{hdr}\n{body}")

    if parsed.get("approvedPlan"):
        max_plan = int(cfg.get("maxPlanChars", 8000))
        plan_txt = str(parsed["approvedPlan"]).strip()
        if len(plan_txt) > max_plan:
            plan_txt = plan_txt[:max_plan] + "\n...[plan truncated; read full artifact on disk]"
        p_hdr = "### Latest Plan Artifact (recorded)"
        if parsed.get("approvedPlanPath"):
            p_hdr += f"\nPath: `{parsed['approvedPlanPath']}`"
        sections.append(f"{p_hdr}\n{plan_txt}")

    if parsed.get("taskList"):
        tl = "\n".join(f"- [{t['status']}] {t['title']}" for t in parsed["taskList"][-30:])
        sections.append(f"### Active Task Checklist (`update_steps`, recorded)\n{tl}")

    if git_state:
        sections.append(f"### Git State (recorded)\n```text\n{git_state}\n```")

    edited = parsed.get("filesEdited") or []
    read = parsed.get("filesRead") or []
    if edited or read:
        fl = []
        if edited:
            extra = f" *(+{len(edited) - 25} earlier omitted)*" if len(edited) > 25 else ""
            fl.append(f"**Edited/Written (re-read before editing){extra}:**\n" + "\n".join(f"- `{p}`" for p in edited[-25:]))
        if read:
            extra = f" *(+{len(read) - 25} earlier omitted)*" if len(read) > 25 else ""
            fl.append(f"**Read{extra}:**\n" + "\n".join(f"- `{p}`" for p in read[-25:]))
        sections.append("### Files Touched (recorded; paths only, shell edits not tracked)\n" + "\n".join(fl))

    if parsed.get("commands"):
        cmd_lines = []
        for c in parsed["commands"]:
            ec = c["exitCode"]
            tag = "ok" if ec == 0 else (f"exit {ec}" if ec is not None else "run")
            label = c["summary"] or c["command"]
            cmd_lines.append(f"- [{tag}] {label}: `{c['command']}`")
        sections.append("### Recent Shell Commands (recorded)\n" + "\n".join(cmd_lines))

    images = _find_uploaded_images(artifact_dir)
    if images:
        im_lines = [f"- `{im['name']}` ({im['bytes'] // 1024} KB) — `{im['path']}`" for im in images]
        sections.append(
            "### Images Attached by User (recorded — inspect via `read_file` only when needed)\n"
            + "\n".join(im_lines)
        )

    if parsed.get("backgroundTasks"):
        bg_lines = []
        for b in parsed["backgroundTasks"]:
            bid = f" (id `{b['id']}`)" if b.get("id") else ""
            bg_lines.append(f"- {b['summary']}{bid}: `{b['command']}`")
        sections.append("### Background Processes Started Earlier (recorded)\n" + "\n".join(bg_lines))

    if parsed.get("wakeups"):
        wk_lines = []
        for w in parsed["wakeups"]:
            wid = f" (id `{w['id']}`)" if w.get("id") else ""
            wk_lines.append(f"- {w['kind']} `{w['when']}`{wid}: {w['prompt']}")
        sections.append("### Scheduled Wakeups (recorded)\n" + "\n".join(wk_lines))

    if parsed.get("subagents"):
        sa_lines = []
        for s in parsed["subagents"]:
            sid = f" (`{s['id']}`)" if s.get("id") else ""
            sa_lines.append(f"- {s['role'] or s['type']} [{s['type']}]{sid}")
        sections.append("### Earlier Subagents (recorded — `send_message` with id continues one)\n" + "\n".join(sa_lines))

    artifacts = _find_session_artifacts(artifact_dir)
    if artifacts:
        sections.append("### Session Artifacts on Disk (recorded)\n" + "\n".join(f"- `{a}`" for a in artifacts))

    earlier = _find_earlier_handoffs(artifact_dir, parsed.get("earlierHandoffs"))
    if earlier:
        sections.append(
            "### Earlier Handoffs in This Session (recorded)\n"
            + "\n".join(f"- `{p}`" for p in earlier)
        )

    if parsed.get("lastReply"):
        lr = parsed["lastReply"]
        if len(lr) > 1400:
            # Keep the tail so closing questions and final commitments survive intact
            lr = "...[earlier lines truncated]\n" + lr[-1400:]
        sections.append(f"### What the User Last Read From You (recorded tail)\n{lr}")

    chain = parsed.get("transcriptChain") or [parsed.get("fullTranscriptPath", "")]
    chain_lines = "\n".join(f"- `{p}`" for p in chain if p)
    sections.append(
        f"### Full Transcript Chain (recorded)\n{chain_lines}\n"
        f"(Search these files with Python/Select-String if a specific earlier detail is missing.)"
    )
    return "\n\n".join(sections)


def has_tail_checkpoint_bytes(transcript_path: str | Path, max_bytes: int = 65536) -> bool:
    """Ultra-fast O(1) raw-byte tail check (<0.1 ms) so PostInvocation avoids JSON parsing on normal steps."""
    tp = Path(transcript_path)
    try:
        size = tp.stat().st_size
        with tp.open("rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
            chunk = f.read(max_bytes)
        return (b'"CHECKPOINT"' in chunk) or (b"CHECKPOINT" in chunk)
    except Exception:
        return False


def read_latest_handoff_artifact(artifact_dir: str) -> str:
    if not artifact_dir:
        return ""
    p = Path(artifact_dir) / "handoff-latest.md"
    try:
        if p.exists():
            txt = p.read_text(encoding="utf-8").strip()
            if txt:
                return txt
    except Exception:
        pass
    return ""


def _fmt_k(n: int) -> str:
    return f"{n:,} ({n // 1000}k)"


def build_compaction_recovery(
    conv_id: str,
    transcript_path: str,
    artifact_dir: str,
    cwd: str,
    model: str,
    is_sub: bool,
    state: dict[str, Any],
    metrics: dict[str, Any],
    cfg: dict[str, Any],
    via: str,
    checkpoint_triggered: bool,
    auto_continue: bool = False,
    extra_telemetry: dict[str, Any] | None = None,
) -> tuple[str, str]:
    """Single-source-of-truth compaction recovery builder shared by PreInvocation, PostInvocation, and Stop.

    Mutates `state` in place (caller saves atomically), logs telemetry, and returns (injected_msg, user_banner).
    """
    cur = int(metrics.get("latestTokens") or 0)
    prev = int(state.get("lastTokens") or 0)
    latest_step = int(metrics.get("latestStepIndex", -1))
    ckpt_step = int(metrics.get("latestCheckpointStep", -1))

    state["compactions"] = int(state.get("compactions") or 0) + 1
    if ckpt_step >= 0:
        state["lastCheckpointStep"] = ckpt_step
    zero_lag = checkpoint_triggered and (latest_step <= ckpt_step)
    before_toks = int(metrics.get("checkpointTokensBefore") or 0) if checkpoint_triggered else prev
    if before_toks <= 0:
        before_toks = prev or cur
    after_toks = 0 if zero_lag else cur
    if zero_lag:
        state["awaitingPostCompactTokens"] = True
    else:
        state["startTokens"] = cur
        state["awaitingPostCompactTokens"] = False
    state["softNotified"] = False
    state["firmNotified"] = False
    state["stopEnforced"] = False

    telem: dict[str, Any] = {
        "event": "compaction_auto_continue" if auto_continue else "compaction_detected",
        "via": via,
        "conversationId": conv_id,
        "model": model,
        "isSubagent": is_sub,
        "beforeTokens": before_toks,
        "afterTokens": after_toks,
        "compactionNum": state["compactions"],
        "sawCompactMarker": bool(metrics.get("sawCompactMarker")),
        "zeroLag": zero_lag,
        "checkpointStep": ckpt_step,
    }
    if extra_telemetry:
        telem.update(extra_telemetry)
    log_telemetry(telem)

    if is_sub and not bool(cfg.get("recoverSubagentsAfterCompaction", True)):
        return "", ""

    parsed = parse_transcript_full(transcript_path, max_commands=int(cfg.get("maxCommands", 12)))
    git_state = collect_git_state(cwd)
    recorded = format_recorded_block(parsed, git_state, artifact_dir, cfg, save_archive=True)
    pre_handoff = read_latest_handoff_artifact(artifact_dir)
    pre_block = (
        f"\n\n---\n\n## Pre-Compaction Handoff (written before compaction)\n\n{pre_handoff}"
        if pre_handoff
        else ""
    )

    delta_hdr = (
        f"compacted from {_fmt_k(before_toks)} tokens (CHECKPOINT step {ckpt_step})"
        if zero_lag
        else f"{_fmt_k(before_toks)} -> {_fmt_k(after_toks)} tokens"
    )
    delta_banner = (
        f"`{before_toks // 1000}k` tokens compacted"
        if zero_lag
        else f"`{before_toks // 1000}k -> {after_toks // 1000}k` tokens"
    )

    if auto_continue:
        directive = (
            "Antigravity just completed context compaction and this hook auto-continued the turn so you do not stall.\n"
            "- **Make compaction visible:** Start with one brief, crisp status line (e.g. `Compacted (~"
            f"{before_toks // 1000}k tokens -> fresh context) — resuming ...` or `Compacted (~"
            f"{before_toks // 1000}k tokens -> fresh context) — ready.`) so the user clearly sees compaction succeeded.\n"
            "- **If there is an active in-progress task / pending next step:** resume and execute it immediately without asking permission.\n"
            "- **If prior work was already finished and you were waiting on the user:** confirm compaction succeeded and summarize current status/options in 2-3 lines so the user never sees a blank response.\n"
            "- Re-read any active plan/STATE artifact listed below before editing; do not recap or expose this internal recovery wrapper."
        )
        banner_tail = " Continuing automatically..."
    else:
        directive = (
            "Antigravity compacted earlier turns. The deterministic record below restores exact verbatim user "
            "instructions and workspace state. Start your reply with a brief 1-line note confirming compaction "
            f"occurred (Compaction #{state['compactions']}, {delta_hdr}) so the user has clear visibility, re-read "
            "any active plan/STATE artifact listed below before continuing, and do not recap this internal recovery wrapper."
        )
        banner_tail = ""

    injected_msg = (
        f"[CONTEXT RECOVERY{' + AUTO-CONTINUE' if auto_continue else ''} — Compaction #{state['compactions']} "
        f"detected: {delta_hdr}]\n\n"
        f"{directive}\n\n"
        f"{recorded}{pre_block}"
    )
    user_banner = (
        f"**Context Compacted (#{state['compactions']}):** {delta_banner} — deterministic verbatim record"
        f"{' + pre-compaction handoff' if pre_handoff else ''} restored.{banner_tail}"
    )
    return injected_msg, user_banner


def save_config_atomic(updates: dict[str, Any]) -> dict[str, Any]:
    """Validate and atomically persist user-editable config fields to config.json."""
    cfg = load_config()
    if "softTokens" in updates:
        cfg["softTokens"] = max(40_000, min(900_000, int(updates["softTokens"])))
    if "firmTokens" in updates:
        cfg["firmTokens"] = max(cfg["softTokens"] + 30_000, min(960_000, int(updates["firmTokens"])))
    if "minGrowthAfterReset" in updates:
        cfg["minGrowthAfterReset"] = max(10_000, min(200_000, int(updates["minGrowthAfterReset"])))
    for bkey in (
        "autoContinueAfterCompaction",
        "enforceFirmOnStop",
        "skipSubagentsForNotices",
        "recoverSubagentsAfterCompaction",
    ):
        if bkey in updates:
            cfg[bkey] = bool(updates[bkey])
    tmp = CONFIG_PATH.with_suffix(f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, CONFIG_PATH)
    return cfg


def read_recent_telemetry(limit: int = 30) -> list[dict[str, Any]]:
    stats = ensure_data_dir() / "context-stats.jsonl"
    if not stats.exists():
        return []
    out: list[dict[str, Any]] = []
    for line in _read_tail_lines(stats, 65536):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
            if isinstance(d, dict):
                out.append(d)
        except Exception:
            continue
    return list(reversed(out[-limit:]))


def _first_user_preview(transcript_path: Path) -> str:
    for line in _read_head_lines(transcript_path, 32768):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        if d.get("type") == "USER_INPUT" and d.get("source") == "USER_EXPLICIT":
            txt = _extract_user_text(str(d.get("content") or ""))
            if not txt:
                continue
            # If this is a chained handoff seed, surface the Handoff header or first real line
            if "<!-- handoff-lineage:" in txt:
                for ln in txt.splitlines():
                    ln = ln.strip()
                    if ln and not ln.startswith("<!--"):
                        return re.sub(r"\s+", " ", ln)[:76]
            return re.sub(r"\s+", " ", txt)[:76]
    return ""


def _summarize_conversation(conv_id: str, brain_dir: Path, cfg: dict[str, Any], include_artifacts: bool = False) -> dict[str, Any] | None:
    tp = brain_dir / ".system_generated" / "logs" / "transcript.jsonl"
    if not tp.exists():
        return None
    try:
        mtime = tp.stat().st_mtime
    except Exception:
        return None

    state = load_state(conv_id)
    is_sub = state.get("isSubagent")
    if is_sub is None:
        is_sub = is_subagent_conversation(conv_id, tp)
    metrics = read_live_metrics(tp, need_baseline=int(state.get("startTokens") or 0) == 0)
    cur = int(metrics.get("latestTokens") or 0)
    model = str(metrics.get("model") or "unknown")
    soft, firm, window = resolve_thresholds(model, cfg)
    cached = int(metrics.get("latestCached") or 0)
    inp = int(metrics.get("latestInput") or 0)
    out_tok = int(metrics.get("latestOutput") or 0)
    cache_pct = round((cached / cur) * 100.0, 1) if cur > 0 else 0.0
    pace = int(metrics.get("pacePerStep") or 0)
    start_toks = int(state.get("startTokens") or 0) or int(metrics.get("baselineTokens") or 0) or cur
    peak_toks = max(int(state.get("peakTokens") or 0), cur)
    compactions = int(state.get("compactions") or 0)
    if compactions == 0 and int(metrics.get("latestCheckpointStep", -1)) >= 0:
        compactions = 1

    room_soft = max(0, soft - cur)
    room_firm = max(0, firm - cur)
    steps_to_soft = max(1, room_soft // pace) if (pace > 0 and room_soft > 0) else 0
    steps_to_firm = max(1, room_firm // pace) if (pace > 0 and room_firm > 0) else 0

    if cur >= firm:
        stage = "firm"
    elif cur >= soft:
        stage = "soft"
    elif compactions > 0 and cur < max(soft // 2, 120_000):
        stage = "compacted"
    else:
        stage = "healthy"

    item: dict[str, Any] = {
        "conversationId": conv_id,
        "shortId": conv_id[:8],
        "title": _first_user_preview(tp) or f"Session {conv_id[:8]}",
        "isSubagent": bool(is_sub),
        "model": model,
        "latestTokens": cur,
        "latestInput": inp,
        "latestCached": cached,
        "latestOutput": out_tok,
        "cacheHitPct": cache_pct,
        "window": window,
        "windowPct": round((cur / window) * 100.0, 1) if window > 0 else 0.0,
        "softTokens": soft,
        "firmTokens": firm,
        "startTokens": start_toks,
        "peakTokens": peak_toks,
        "pacePerStep": pace,
        "roomToSoft": room_soft,
        "roomToFirm": room_firm,
        "stepsToSoft": steps_to_soft,
        "stepsToFirm": steps_to_firm,
        "stage": stage,
        "compactions": compactions,
        "softNotified": bool(state.get("softNotified")),
        "firmNotified": bool(state.get("firmNotified")),
        "stopEnforced": bool(state.get("stopEnforced")),
        "lastStepIndex": int(metrics.get("latestStepIndex", -1)),
        "latestCheckpointStep": int(metrics.get("latestCheckpointStep", -1)),
        "updatedAt": dt.datetime.fromtimestamp(mtime, tz=dt.timezone.utc).isoformat(),
        "updatedEpoch": mtime,
        "artifactDir": str(brain_dir),
        "transcriptPath": str(tp),
    }

    if include_artifacts:
        handoff_files: list[dict[str, Any]] = []
        for fname in ("handoff-latest.md", "handoff-chain-seed.md", "handoff-messages.md"):
            fp = brain_dir / fname
            if fp.is_file():
                handoff_files.append(
                    {
                        "name": fname,
                        "path": str(fp),
                        "bytes": fp.stat().st_size,
                        "updatedAt": dt.datetime.fromtimestamp(fp.stat().st_mtime, tz=dt.timezone.utc).isoformat(),
                    }
                )
        for eh in _find_earlier_handoffs(str(brain_dir)):
            ep = Path(eh)
            if ep.is_file():
                handoff_files.append(
                    {
                        "name": ep.name,
                        "path": str(ep),
                        "bytes": ep.stat().st_size,
                        "updatedAt": dt.datetime.fromtimestamp(ep.stat().st_mtime, tz=dt.timezone.utc).isoformat(),
                    }
                )
        item["handoffFiles"] = handoff_files
        item["hasLatestHandoff"] = (brain_dir / "handoff-latest.md").is_file()
        item["hasReadyChainSeed"] = (brain_dir / "handoff-chain-seed.md").is_file() or (brain_dir / "handoff-latest.md").is_file()
        item["uploadedImages"] = _find_uploaded_images(str(brain_dir))
    return item


def build_status_snapshot(
    conversation_id: str | None = None,
    include_subagents: bool = False,
    max_sessions: int = 15,
) -> dict[str, Any]:
    """Build a complete live status payload for the Antigravity MCP App UI."""
    cfg = load_config()
    brain_root = get_app_data_dir() / "brain"
    candidates: list[tuple[float, str, Path]] = []
    if brain_root.is_dir():
        for entry in brain_root.iterdir():
            if not entry.is_dir():
                continue
            tp = entry / ".system_generated" / "logs" / "transcript.jsonl"
            if tp.is_file():
                try:
                    candidates.append((tp.stat().st_mtime, entry.name, entry))
                except Exception:
                    pass
    candidates.sort(key=lambda x: x[0], reverse=True)

    sessions: list[dict[str, Any]] = []
    for _mtime, cid, bdir in candidates[: max_sessions * 3]:
        s = _summarize_conversation(cid, bdir, cfg, include_artifacts=False)
        if not s:
            continue
        if s["isSubagent"] and not include_subagents and cid != conversation_id:
            continue
        if s["latestTokens"] <= 0 and cid != conversation_id:
            continue
        sessions.append(s)
        if len(sessions) >= max_sessions:
            break

    active_id = conversation_id or (sessions[0]["conversationId"] if sessions else "")
    active: dict[str, Any] | None = None
    if active_id:
        bdir = brain_root / active_id
        if bdir.is_dir():
            active = _summarize_conversation(active_id, bdir, cfg, include_artifacts=True)

    return {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "active": active,
        "sessions": sessions,
        "recentEvents": read_recent_telemetry(25),
        "config": {
            "softTokens": int(cfg["softTokens"]),
            "firmTokens": int(cfg["firmTokens"]),
            "minGrowthAfterReset": int(cfg["minGrowthAfterReset"]),
            "softWindowRatio": float(cfg["softWindowRatio"]),
            "firmWindowRatio": float(cfg["firmWindowRatio"]),
            "autoContinueAfterCompaction": bool(cfg.get("autoContinueAfterCompaction", True)),
            "enforceFirmOnStop": bool(cfg.get("enforceFirmOnStop", True)),
            "skipSubagentsForNotices": bool(cfg.get("skipSubagentsForNotices", True)),
            "recoverSubagentsAfterCompaction": bool(cfg.get("recoverSubagentsAfterCompaction", True)),
        },
        "pluginPaths": {
            "configPath": str(CONFIG_PATH),
            "dataDir": str(ensure_data_dir()),
        },
    }
