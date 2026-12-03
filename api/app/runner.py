"""Run a service on local files or on file URLs and record a report."""

from __future__ import annotations

import tempfile
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import httpx

from app.config import Settings
from app.reports import file_sha256, save_report
from app.services import Service, code_sha256, ens_name, run_service, summarize, validate_file_count
from app.storage import download_file


def safe_filename(name: str, fallback: str) -> str:
    cleaned = Path(name.strip()).name
    return cleaned or fallback


def temp_path(name: str) -> Path:
    return Path(tempfile.gettempdir()) / f"{uuid.uuid4()}_{name}"


async def execute(
    service: Service,
    paths: list[Path],
    names: list[str],
    noise_threshold_percent: float,
    settings: Settings,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run the service and save its report. Returns (report, full_output)."""
    inputs = [
        {"name": name, "sha256": file_sha256(path), "bytes": path.stat().st_size}
        for path, name in zip(paths, names)
    ]
    output = await run_service(service, paths, names, noise_threshold_percent, settings)
    report = save_report(
        settings=settings,
        service_name=ens_name(service, settings),
        service_label=service.label,
        code_sha256=code_sha256(),
        inputs=inputs,
        params={"noise_threshold_percent": noise_threshold_percent},
        output=output,
        summary=summarize(output),
    )
    return report, output


async def execute_from_urls(
    service: Service,
    file_urls: list[str],
    noise_threshold_percent: float,
    settings: Settings,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Download the files, run the service, always clean up."""
    validate_file_count(service, len(file_urls))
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
        return await execute(service, paths, names, noise_threshold_percent, settings)
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
