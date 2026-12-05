"""Run reports: the public track record of each service name.

Every run writes a small report (who ran, which code, hashes of inputs and
result, a summary) plus the full result. Agents read `GET /services/<label>/reports`
(the URL is in the ENS record `xyz.invoka.reports`) before choosing a service.
"""

from __future__ import annotations

import hashlib
import asyncio
import json
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app import blobstore
from app.config import Settings

_REPORT_ID = re.compile(r"^[0-9a-f]{16}$")


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def json_sha256(data: Any) -> str:
    canonical = json.dumps(data, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(canonical.encode()).hexdigest()


def is_report_id(value: str) -> bool:
    return bool(_REPORT_ID.match(value))


def build_report(
    *,
    report_id: str,
    settings: Settings,
    service_name: str,
    service_label: str,
    code_sha256: str,
    inputs: list[dict[str, Any]],
    params: dict[str, Any],
    output: dict[str, Any],
    summary: dict[str, Any],
    payment: dict[str, Any] | None = None,
    user: str | None = None,
) -> dict[str, Any]:
    return {
        "id": report_id,
        "service": service_name,
        "label": service_label,
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "code_sha256": code_sha256,
        "params": params,
        "inputs": inputs,
        "payment": payment,
        # The signed-in person who asked for the run (their agent may be the payer).
        "user": user.lower() if user else None,
        "result_sha256": json_sha256(output),
        "result_url": f"{settings.public_url}/reports/{report_id}/result",
        "summary": summary,
    }


def runs_are_private(settings: Settings) -> bool:
    """A hosted API, or one with the web app's secret, serves many people: runs are private.

    A local API with no secret serves the one person running it.
    """
    return settings.hosted_demo or bool(settings.internal_api_secret)


def public_report(report: dict[str, Any]) -> dict[str, Any]:
    """What anyone may read about a paid run: the track record, not the content.

    Keeps the service, code hash, input and result hashes, payment and time. Drops who asked
    (``user``), what they asked (``params``), file names and the summary: those are read only
    by the signed-in web app, which checks the owner.
    """
    keep = ("id", "service", "label", "created_at", "code_sha256", "payment", "result_sha256")
    view = {k: report.get(k) for k in keep}
    view["inputs"] = [{"sha256": i.get("sha256"), "bytes": i.get("bytes")} for i in report.get("inputs") or []]
    view["private"] = True
    return view


async def save_report(
    *,
    settings: Settings,
    service_name: str,
    service_label: str,
    code_sha256: str,
    inputs: list[dict[str, Any]],
    params: dict[str, Any],
    output: dict[str, Any],
    summary: dict[str, Any],
    payment: dict[str, Any] | None = None,
    user: str | None = None,
) -> dict[str, Any]:
    report_id = secrets.token_hex(8)
    report = build_report(
        report_id=report_id, settings=settings, service_name=service_name,
        service_label=service_label, code_sha256=code_sha256, inputs=inputs,
        params=params, output=output, summary=summary, payment=payment, user=user,
    )
    if settings.hosted_demo:
        # Hosted (Vercel): no lasting disk, keep the records in private Blob storage.
        await blobstore.put_bytes(blobstore.key(settings, "results", f"{report_id}.json"),
                                  json.dumps(output, default=str).encode())
        await blobstore.put_json(blobstore.key(settings, "reports", f"{report_id}.json"), report)
        if report["user"]:
            # Small index so "My analyses" does not need to read every report.
            await blobstore.put_json(blobstore.key(settings, "users", report["user"], f"{report_id}.json"),
                                     {"id": report_id})
        return report
    settings.reports_dir.mkdir(parents=True, exist_ok=True)
    (settings.reports_dir / f"{report_id}.result.json").write_text(
        json.dumps(output, default=str)
    )
    (settings.reports_dir / f"{report_id}.json").write_text(json.dumps(report, indent=2))
    return report


async def load_report(settings: Settings, report_id: str) -> dict[str, Any] | None:
    if not is_report_id(report_id):
        return None
    if settings.hosted_demo:
        return await blobstore.get_json(blobstore.key(settings, "reports", f"{report_id}.json"))
    path = settings.reports_dir / f"{report_id}.json"
    return json.loads(path.read_text()) if path.exists() else None


def load_result_path(settings: Settings, report_id: str) -> Path | None:
    """Local result file (local runs only; hosted results are in Blob, see load_result)."""
    if not is_report_id(report_id):
        return None
    path = settings.reports_dir / f"{report_id}.result.json"
    return path if path.exists() else None


async def load_result(settings: Settings, report_id: str) -> bytes | None:
    """The full result JSON of a run, as bytes."""
    if not is_report_id(report_id):
        return None
    if settings.hosted_demo:
        return await blobstore.get_bytes(blobstore.key(settings, "results", f"{report_id}.json"))
    path = load_result_path(settings, report_id)
    return path.read_bytes() if path else None


def report_user(report: dict[str, Any]) -> str | None:
    """Who the run belongs to. Older runs were paid by the user's own wallet."""
    user = report.get("user") or (report.get("payment") or {}).get("from")
    return user.lower() if user else None


async def _hosted_reports(settings: Settings, user: str | None) -> list[dict[str, Any]]:
    if user:
        paths = await blobstore.list_paths(blobstore.key(settings, "users", user.lower(), ""), limit=500)
        ids = [p.rsplit("/", 1)[-1].removesuffix(".json") for p in paths]
    else:
        paths = await blobstore.list_paths(blobstore.key(settings, "reports", ""), limit=500)
        ids = [p.rsplit("/", 1)[-1].removesuffix(".json") for p in paths]
    found = await asyncio.gather(*(load_report(settings, i) for i in ids if is_report_id(i)))
    return [r for r in found if r]


async def list_reports(
    settings: Settings, label: str | None = None, limit: int | None = 50, user: str | None = None
) -> list[dict[str, Any]]:
    if settings.hosted_demo:
        reports = [
            r for r in await _hosted_reports(settings, user)
            if (label is None or r.get("label") == label) and (user is None or report_user(r) == user.lower())
        ]
        reports.sort(key=lambda r: r.get("created_at", ""), reverse=True)
        return reports if limit is None else reports[:limit]
    if not settings.reports_dir.exists():
        return []
    reports = []
    for path in settings.reports_dir.glob("*.json"):
        if path.name.endswith(".result.json") or ".ai" in path.name:
            continue
        report = json.loads(path.read_text())
        if (label is None or report.get("label") == label) and (
            user is None or report_user(report) == user.lower()
        ):
            reports.append(report)
    reports.sort(key=lambda r: r.get("created_at", ""), reverse=True)
    return reports if limit is None else reports[:limit]


def stats(reports: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "runs": len(reports),
        "last_run_at": reports[0]["created_at"] if reports else None,
    }
