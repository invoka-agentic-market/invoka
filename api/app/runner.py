"""Run a service on local files or on file URLs, charge for it, and record a report."""

from __future__ import annotations

import hashlib
import re
import tempfile
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import httpx
from vercel import blob

from app.config import Settings
from app.payments import PendingPayment, release, settle, verify
from app.reports import file_sha256, save_report
from app.services import (
    Service,
    code_sha256,
    ens_name,
    run_service,
    run_text_service,
    summarize,
    validate_file_count,
    validate_text_input,
)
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
    params = {"noise_threshold_percent": noise_threshold_percent, "goal": (goal or "")[:2000]}
    return await _record(service, settings, pending, inputs, params, output, user)


async def _record(
    service: Service,
    settings: Settings,
    pending: PendingPayment | None,
    inputs: list[dict[str, Any]],
    params: dict[str, Any],
    output: dict[str, Any],
    user: str | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    # Settle only after the analysis worked: a failed run costs the caller nothing.
    payment = await settle(settings, pending, ens_name=ens_name(service, settings)) if pending else None
    report = await save_report(
        settings=settings,
        service_name=ens_name(service, settings),
        service_label=service.label,
        code_sha256=code_sha256(),
        inputs=inputs,
        params=params,
        output=output,
        summary=summarize(output),
        payment=payment,
        user=user,
    )
    return report, output


async def execute_input(
    service: Service,
    raw_input: Any,
    settings: Settings,
    payment_header: str | None = None,
    resource_url: str = "",
    goal: str | None = None,
    user: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Text-input services (no files): check the input, charge, run, settle, save the report."""
    if settings.demo_only:
        raise ValueError("The public demo runs the bundled sample only.")
    if not service.takes_text:
        raise ValueError(f"{service.label} takes files, not a JSON input.")
    values = validate_text_input(service, raw_input)  # before charging: a typo costs nothing
    pending = await charge(service, settings, payment_header, resource_url)
    try:
        output = await run_text_service(service, values, settings)
        inputs = [
            {"name": f"{key}: {value}", "value": value,
             "sha256": hashlib.sha256(value.encode()).hexdigest(), "bytes": len(value.encode())}
            for key, value in values.items()
        ]
        params = {"input": values, "goal": (goal or "")[:2000]}
        return await _record(service, settings, pending, inputs, params, output, user)
    except Exception:
        if pending:
            await release(settings, pending.nonce)
        raise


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
            await release(settings, pending.nonce)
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
            await release(settings, pending.nonce)
        raise
    finally:
        for path in paths:
            path.unlink(missing_ok=True)


def upload_owner(settings: Settings, pathname: str) -> str | None:
    """The wallet that owns a browser upload, or None if the pathname is not a valid upload.

    Uploads live at invoka-uploads/<environment>/<wallet>/<random id>/<file name>.
    """
    m = re.fullmatch(
        rf"invoka-uploads/{re.escape(settings.demo_storage_prefix)}/(0x[0-9a-f]{{40}})/[0-9a-f]{{32}}/([^/]{{1,180}})",
        pathname,
    )
    return m.group(1) if m and m.group(2).lower().endswith(MZML_SUFFIXES + TABLE_SUFFIXES) else None


MZML_SUFFIXES = (".mzml", ".mzml.gz")
TABLE_SUFFIXES = (".csv", ".tsv", ".txt", ".tab", ".xlsx", ".xlsm")


def upload_suffixes(service: Service) -> tuple[str, ...]:
    """The file name endings a service reads from an upload."""
    return TABLE_SUFFIXES if service.input_type == "table" else MZML_SUFFIXES


async def _download_upload(pathname: str, path: Path, max_bytes: int) -> None:
    size = 0
    try:
        async with blob.stream_blob(pathname, access="private") as download:
            with path.open("wb") as out:
                async for chunk in download:
                    size += len(chunk)
                    if size > max_bytes:
                        raise ValueError(f"{Path(pathname).name} is larger than the {max_bytes // 1048576} MB limit.")
                    out.write(chunk)
    except blob.BlobNotFoundError as exc:
        raise ValueError(f"Upload {Path(pathname).name} was not found. Upload it again.") from exc


async def execute_from_uploads(
    service: Service,
    uploads: list[str],
    noise_threshold_percent: float,
    settings: Settings,
    payment_header: str | None = None,
    resource_url: str = "",
    goal: str | None = None,
    user: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Hosted app: run on files the signed-in user uploaded to private Blob storage.

    Checks the files belong to the user, charges first (so unpaid calls read nothing),
    then reads, runs and cleans up.
    """
    if settings.demo_only:
        raise ValueError("The public demo runs the bundled sample only.")
    if not settings.hosted_demo:
        raise ValueError("Uploads to Blob storage are only used by the hosted app.")
    owner = (user or "").lower()
    if not owner or any(upload_owner(settings, u) != owner for u in uploads):
        raise ValueError("Each upload must be a file uploaded by the signed-in user.")
    if any(not u.lower().endswith(upload_suffixes(service)) for u in uploads):
        raise ValueError(f"{service.label} reads {service.input_format} files.")
    validate_file_count(service, len(uploads))
    pending = await charge(service, settings, payment_header, resource_url)
    paths: list[Path] = []
    names: list[str] = []
    try:
        for upload in uploads:
            name = safe_filename(upload.rsplit("/", 1)[-1], "sample")
            path = temp_path(name)
            paths.append(path)
            names.append(name)
            await _download_upload(upload, path, settings.max_download_mb * 1024 * 1024)
        return await _analyze(service, paths, names, noise_threshold_percent, settings, pending, goal, user)
    except Exception:
        if pending:
            await release(settings, pending.nonce)
        raise
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
