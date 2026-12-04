"""AI-written report: turns a run's results into a plain-language report.

Uses any OpenAI-compatible chat completions API (set AI_API_URL, AI_API_KEY,
AI_MODEL), so a free Gemini, Groq or OpenRouter key works. The report is written
once per run, stored next to the data report, and hashed.
"""

from __future__ import annotations

import asyncio
import json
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


class AIReportError(Exception):
    pass


def _path(settings: Settings, report_id: str):
    return settings.reports_dir / f"{report_id}.ai.json"


def load_ai_report(settings: Settings, report_id: str) -> dict[str, Any] | None:
    if not is_report_id(report_id):
        return None
    path = _path(settings, report_id)
    return json.loads(path.read_text()) if path.exists() else None


def _blob_path(settings: Settings, report_id: str) -> str:
    return f"invoka-demo/{settings.demo_storage_prefix}/{report_id}.ai.json"


async def read_ai_report(settings: Settings, report_id: str) -> dict[str, Any] | None:
    if not settings.hosted_demo:
        return load_ai_report(settings, report_id)
    if not is_report_id(report_id):
        return None
    try:
        stored = await blob.get_blob(_blob_path(settings, report_id), access="private")
    except blob.BlobNotFoundError:
        return None
    return json.loads(stored.body)


# Provider is busy or rate-limited: worth retrying after a short wait.
_RETRY_STATUS = {429, 500, 502, 503, 504}
_RETRY_DELAYS = (2.0, 5.0, 10.0)


async def _call_with_retries(settings: Settings, report: dict[str, Any]) -> httpx.Response:
    """POST to the chat API, retrying when the provider is busy. Raises AIReportError."""
    body = {
        "model": settings.ai_model,
        "max_tokens": 1500,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": _prompt(report)},
        ],
    }
    resp: httpx.Response | None = None
    async with httpx.AsyncClient(timeout=120.0) as client:
        for attempt, delay in enumerate((*_RETRY_DELAYS, None)):
            try:
                resp = await client.post(
                    f"{settings.ai_api_url}/chat/completions",
                    headers={"Authorization": f"Bearer {settings.ai_api_key}"},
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
            f"The AI model ({settings.ai_model}) is busy or rate-limited right now "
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


async def write_ai_report(settings: Settings, report: dict[str, Any]) -> dict[str, Any]:
    """Generate (or return the stored) AI report for a data report."""
    existing = await read_ai_report(settings, report["id"])
    if existing:
        return existing
    if not settings.ai_enabled:
        raise AIReportError("AI reports are not configured (set AI_API_KEY and AI_MODEL).")

    resp = await _call_with_retries(settings, report)
    try:
        markdown = resp.json()["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise AIReportError("Unexpected response from the AI provider.") from exc
    if not markdown:
        raise AIReportError("The AI provider returned an empty report.")

    ai_report = {
        "report_id": report["id"],
        "model": settings.ai_model,
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "data_report_sha256": json_sha256(report),
        "markdown": markdown,
    }
    ai_report["sha256"] = json_sha256(markdown)
    if settings.hosted_demo:
        try:
            await blob.put_blob(
                _blob_path(settings, report["id"]), json.dumps(ai_report).encode(),
                access="private", content_type="application/json",
            )
        except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
            if stored := await read_ai_report(settings, report["id"]):
                return stored
            raise
    else:
        _path(settings, report["id"]).write_text(json.dumps(ai_report, indent=2))
    return ai_report
