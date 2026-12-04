"""Run a service on local files or on file URLs, charge for it, and record a report."""

from __future__ import annotations

import tempfile
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import httpx

from app.config import Settings
from app.payments import PendingPayment, release, settle, verify
from app.reports import file_sha256, save_report
from app.services import Service, code_sha256, ens_name, run_service, summarize, validate_file_count
from app.storage import download_file


def safe_filename(name: str, fallback: str) -> str:
    cleaned = Path(name.strip()).name
    return cleaned or fallback


def temp_path(name: str) -> Path:
    return Path(tempfile.gettempdir()) / f"{uuid.uuid4()}_{name}"


async def charge(
    service: Service, settings: Settings, payment_header: str | None, resource_url: str
) -> PendingPayment | None:
    """Verify and claim the x402 payment for one run. None when payments are off."""
    if not settings.payments_enabled:
        return None
    return await verify(
        settings,
        payment_header,
        price=service.price,
        ens_name=ens_name(service, settings),
        url=resource_url,
        description=service.title,
    )


async def _analyze(
    service: Service,
    paths: list[Path],
    names: list[str],
    noise_threshold_percent: float,
    settings: Settings,
    pending: PendingPayment | None,
    goal: str | None = None,
    user: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    inputs = [
        {"name": name, "sha256": file_sha256(path), "bytes": path.stat().st_size}
        for path, name in zip(paths, names)
    ]
    output = await run_service(service, paths, names, noise_threshold_percent, settings)
    # Settle only after the analysis worked: a failed run costs the caller nothing.
    payment = await settle(settings, pending, ens_name=ens_name(service, settings)) if pending else None
    report = save_report(
        settings=settings,
        service_name=ens_name(service, settings),
        service_label=service.label,
        code_sha256=code_sha256(),
        inputs=inputs,
        params={"noise_threshold_percent": noise_threshold_percent, "goal": (goal or "")[:2000]},
        output=output,
        summary=summarize(output),
        payment=payment,
        user=user,
    )
    return report, output


async def execute(
    service: Service,
    paths: list[Path],
    names: list[str],
    noise_threshold_percent: float,
    settings: Settings,
    payment_header: str | None = None,
    resource_url: str = "",
    goal: str | None = None,
    user: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Charge, run the service on local files and save its report. Returns (report, output)."""
    validate_file_count(service, len(paths))
    pending = await charge(service, settings, payment_header, resource_url)
    try:
        return await _analyze(service, paths, names, noise_threshold_percent, settings, pending, goal, user)
    except Exception:
        if pending:
            release(settings, pending.nonce)
        raise


async def execute_from_urls(
    service: Service,
    file_urls: list[str],
    noise_threshold_percent: float,
    settings: Settings,
    payment_header: str | None = None,
    resource_url: str = "",
    goal: str | None = None,
    user: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Charge first (so unpaid calls download nothing), then download, run, clean up."""
    if settings.demo_only:
        raise ValueError("The public demo runs the bundled sample only.")
    validate_file_count(service, len(file_urls))
    pending = await charge(service, settings, payment_header, resource_url)
    paths: list[Path] = []
    names: list[str] = []
    try:
        async with httpx.AsyncClient() as client:
            for i, url in enumerate(file_urls):
                name = safe_filename(unquote(urlparse(url).path), f"file_{i}.mzML")
                path = temp_path(name)
                paths.append(path)
                names.append(name)
                await download_file(
                    client, url, path, settings.max_download_mb * 1024 * 1024
                )
        return await _analyze(service, paths, names, noise_threshold_percent, settings, pending, goal, user)
    except Exception:
        if pending:
            release(settings, pending.nonce)
        raise
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
