"""AI-written report: turns a run's results into a plain-language report.

Uses any OpenAI-compatible chat completions API. Two modes:
- standard: AI_API_URL, AI_API_KEY, AI_MODEL (e.g. a free Gemini key);
- deep: a reasoning model, NEBIUS_API_URL, NEBIUS_API_KEY, NEBIUS_MODEL.
Each mode's report is written once per run, stored next to the data report, and hashed.
"""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timezone
from typing import Any

import httpx
from vercel import blob

from app.config import Settings
from app.reports import is_report_id, json_sha256

SYSTEM_PROMPT = """You write analysis reports for researchers, from the results of an automated GC-MS analysis service.

Rules:
- Use only the data provided. Never invent compounds, numbers or methods.
- Library matches are likely identities, not confirmations. Say so where it matters.
- Peak area % is relative abundance in the chromatogram, not concentration.
- If the data cannot answer the user's question, say what is missing.
- Write in Markdown, about 300 to 600 words, with these sections:
  ## Summary
  ## What was analysed
  ## Findings
  ## Limits
  ## Suggested next steps"""

TX_SYSTEM_PROMPT = """You write reports about blockchain transactions for people who are not developers,
from the output of an automated transaction-explainer service.

Rules:
- Use only the data provided. Never invent amounts, names, prices or purposes.
- Names come from ENS primary names or a list of well-known contracts; say an address is unnamed when it is.
- If the data cannot answer the user's question, say what is missing.
- Write in Markdown, about 200 to 400 words, with these sections:
  ## Summary
  ## Who was involved
  ## What moved
  ## Cost
  ## Things to check"""


def _system_prompt(report: dict[str, Any]) -> str:
    return TX_SYSTEM_PROMPT if report.get("label") == "explain-tx" else SYSTEM_PROMPT


class AIReportError(Exception):
    pass


MODES = ("standard", "deep")
# Reasoning models think before answering: allow more tokens and time.
_LIMITS = {"standard": (1500, 120.0), "deep": (8000, 300.0)}
_THINK = re.compile(r"<think>.*?</think>", re.S | re.I)


def _suffix(mode: str) -> str:
    return "ai" if mode == "standard" else f"ai-{mode}"


def _path(settings: Settings, report_id: str, mode: str = "standard"):
    return settings.reports_dir / f"{report_id}.{_suffix(mode)}.json"


def load_ai_report(settings: Settings, report_id: str, mode: str = "standard") -> dict[str, Any] | None:
    if not is_report_id(report_id):
        return None
    path = _path(settings, report_id, mode)
    return json.loads(path.read_text()) if path.exists() else None


def _blob_path(settings: Settings, report_id: str, mode: str = "standard") -> str:
    return f"invoka-demo/{settings.demo_storage_prefix}/{report_id}.{_suffix(mode)}.json"


async def _read_mode(settings: Settings, report_id: str, mode: str) -> dict[str, Any] | None:
    if not settings.hosted_demo:
        return load_ai_report(settings, report_id, mode)
    if not is_report_id(report_id):
        return None
    try:
        stored = await blob.get_blob(_blob_path(settings, report_id, mode), access="private")
    except blob.BlobNotFoundError:
        return None
    return json.loads(stored.body)


async def read_ai_report(settings: Settings, report_id: str, mode: str | None = None) -> dict[str, Any] | None:
    """The stored AI report of a run. Without a mode: the standard one, else the deep one."""
    for m in (mode,) if mode else MODES:
        if found := await _read_mode(settings, report_id, m):
            return found
    return None


# Provider is busy or rate-limited: worth retrying after a short wait.
_RETRY_STATUS = {429, 500, 502, 503, 504}
_RETRY_DELAYS = (2.0, 5.0, 10.0)


async def _call_with_retries(
    settings: Settings,
    report: dict[str, Any] | None,
    mode: str,
    messages: list[dict[str, str]] | None = None,
    limits: tuple[int, float] | None = None,
    delays: tuple[float, ...] = _RETRY_DELAYS,
) -> httpx.Response:
    """POST to the chat API, retrying when the provider is busy. Raises AIReportError."""
    api_url, api_key, model = settings.ai_providers[mode]
    max_tokens, timeout = limits or _LIMITS[mode]
    body = {
        "model": model,
        "max_tokens": max_tokens,
        "messages": messages or [
            {"role": "system", "content": _system_prompt(report or {})},
            {"role": "user", "content": _prompt(report or {})},
        ],
    }
    resp: httpx.Response | None = None
    async with httpx.AsyncClient(timeout=timeout) as client:
        for attempt, delay in enumerate((*delays, None)):
            try:
                resp = await client.post(
                    f"{api_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=body,
                )
            except httpx.HTTPError as exc:
                if delay is None:
                    raise AIReportError(f"Could not reach the AI provider: {exc}") from exc
            else:
                if resp.is_success or resp.status_code not in _RETRY_STATUS or delay is None:
                    break
            await asyncio.sleep(delay)
    assert resp is not None
    if resp.status_code in _RETRY_STATUS:
        raise AIReportError(
            f"The AI model ({model}) is busy or rate-limited right now "
            f"(HTTP {resp.status_code}). Try again in a minute."
        )
    if not resp.is_success:
        raise AIReportError(f"AI provider returned HTTP {resp.status_code}.")
    return resp


def _prompt(report: dict[str, Any]) -> str:
    facts = {
        "user_question": report.get("params", {}).get("goal") or "Not given.",
        "service": report.get("service"),
        "code_sha256": report.get("code_sha256"),
        "input_files": [i.get("name") for i in report.get("inputs", [])],
        "parameters": {k: v for k, v in report.get("params", {}).items() if k != "goal"},
        "results_summary": report.get("summary"),
    }
    return "Write the report for this analysis run.\n\n" + json.dumps(facts, indent=2)


class AIModeUnavailable(AIReportError):
    pass


async def short_ai_summary(
    settings: Settings, system: str, user: str, max_tokens: int = 400, timeout: float = 30.0
) -> tuple[str, str]:
    """A few sentences from the standard model, for a result page. Returns (model, text).

    Kept short and quick (one retry) because it runs inside a paid run; callers keep their
    own deterministic result when this raises AIReportError.
    """
    if "standard" not in settings.ai_providers:
        raise AIModeUnavailable("AI summaries are not configured (set AI_API_KEY and AI_MODEL).")
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    resp = await _call_with_retries(settings, None, "standard", messages, (max_tokens, timeout), (2.0,))
    try:
        content = resp.json()["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise AIReportError("Unexpected response from the AI provider.") from exc
    text = _THINK.sub("", content).strip()
    if not text:
        raise AIReportError("The AI provider returned an empty summary.")
    return settings.ai_providers["standard"][2], text


async def write_ai_report(settings: Settings, report: dict[str, Any], mode: str = "standard") -> dict[str, Any]:
    """Generate (or return the stored) AI report for a data report, with the chosen model."""
    if mode not in MODES:
        raise AIModeUnavailable(f"Unknown report mode '{mode}'. Use one of: {', '.join(MODES)}.")
    existing = await read_ai_report(settings, report["id"], mode)
    if existing:
        return existing
    if mode not in settings.ai_providers:
        raise AIModeUnavailable(
            "Deep reasoning reports are not configured (set NEBIUS_API_KEY and NEBIUS_MODEL)."
            if mode == "deep"
            else "AI reports are not configured (set AI_API_KEY and AI_MODEL)."
        )

    resp = await _call_with_retries(settings, report, mode)
    try:
        content = resp.json()["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise AIReportError("Unexpected response from the AI provider.") from exc
    # Some reasoning models put their thinking in the answer; keep only the report.
    markdown = _THINK.sub("", content).strip()
    if not markdown:
        raise AIReportError("The AI provider returned an empty report.")

    ai_report = {
        "report_id": report["id"],
        "mode": mode,
        "model": settings.ai_providers[mode][2],
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "data_report_sha256": json_sha256(report),
        "markdown": markdown,
    }
    ai_report["sha256"] = json_sha256(markdown)
    if settings.hosted_demo:
        try:
            await blob.put_blob(
                _blob_path(settings, report["id"], mode), json.dumps(ai_report).encode(),
                access="private", content_type="application/json",
            )
        except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
            if stored := await read_ai_report(settings, report["id"], mode):
                return stored
            raise
    else:
        _path(settings, report["id"], mode).write_text(json.dumps(ai_report, indent=2))
    return ai_report
