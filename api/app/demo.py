"""Run and retain the public synthetic sample as one reproducible report."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path
from typing import Any

from vercel import blob

from app.config import Settings
from app.reports import build_report, file_sha256, is_report_id, json_sha256, stats
from app.services import DEMO_LABEL, SERVICES, code_sha256, ens_name, run_service, summarize

_FIXTURE = Path(__file__).parent / "fixtures" / "invoka-synthetic.mzML.gz"


def _context(settings: Settings) -> tuple[str, str, dict[str, Any], dict[str, float]]:
    code = code_sha256()
    sample = {"name": _FIXTURE.name, "sha256": file_sha256(_FIXTURE), "bytes": _FIXTURE.stat().st_size}
    params = {"noise_threshold_percent": settings.default_noise_threshold_percent}
    report_id = json_sha256({
        "version": 1, "code": code, "source": sample, "params": params,
        "service": ens_name(SERVICES[DEMO_LABEL], settings),
    })[:16]
    return report_id, code, sample, params


async def _read(settings: Settings, report_id: str) -> dict[str, Any] | None:
    name = f"{report_id}.json"
    if settings.hosted_demo:
        try:
            response = await blob.get_blob(f"invoka-demo/{settings.demo_storage_prefix}/{name}", access="private")
        except blob.BlobNotFoundError:
            return None
        bundle = json.loads(response.body)
    else:
        try:
            bundle = json.loads((settings.reports_dir / "demo" / name).read_bytes())
        except FileNotFoundError:
            return None
    bundle["report"]["result_url"] = f"{settings.public_url}/reports/{report_id}/result"
    return bundle


async def read_demo(settings: Settings, report_id: str | None = None) -> dict[str, Any] | None:
    if report_id is None:
        report_id, _, _, _ = _context(settings)
    if not is_report_id(report_id):
        return None
    return await _read(settings, report_id)


async def demo_reports(settings: Settings) -> dict[str, Any]:
    bundle = await read_demo(settings)
    reports = [bundle["report"]] if bundle else []
    return {"stats": stats(reports), "reports": reports}


async def run_demo(settings: Settings) -> dict[str, Any]:
    report_id, code, sample, params = _context(settings)
    cached = await _read(settings, report_id)
    if cached is not None:
        return cached
    service = SERVICES[DEMO_LABEL]
    result = await run_service(service, [_FIXTURE], [_FIXTURE.name], params["noise_threshold_percent"], settings)
    report = build_report(
        report_id=report_id, settings=settings, service_name=ens_name(service, settings),
        service_label=service.label, code_sha256=code, inputs=[sample], params=params,
        output=result, summary=summarize(result),
    )
    bundle = {"report": report, "result": result}
    payload = json.dumps(bundle, default=str).encode()
    name = f"{report_id}.json"
    if settings.hosted_demo:
        try:
            await blob.put_blob(
                f"invoka-demo/{settings.demo_storage_prefix}/{name}", payload,
                access="private", content_type="application/json",
            )
        except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
            # Another first request may have already written the same report.
            if existing := await _read(settings, report_id):
                return existing
            raise
    else:
        directory = settings.reports_dir / "demo"
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as temp:
            path = Path(temp.name)
            try:
                temp.write(payload)
                temp.close()
                try:
                    (directory / name).hardlink_to(path)
                except FileExistsError:
                    if existing := await _read(settings, report_id):
                        return existing
                    raise
            finally:
                path.unlink(missing_ok=True)
    return bundle
