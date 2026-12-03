"""HTTP API: analysis services that are published as ENS names."""

from __future__ import annotations

import contextlib
import logging
from pathlib import Path
from typing import Annotated, Any

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel, Field

from app.ai_report import AIReportError, load_ai_report, write_ai_report
from app.config import get_settings
from app.mcp_server import mcp
from app.payments import PaymentRequired
from app.reports import list_reports, load_report, load_result_path, stats
from app.runner import execute, execute_from_urls, safe_filename, temp_path
from app.services import SERVICES, Service, ens_records, manifest, payment_info, validate_file_count

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("invoka-api")

_settings = get_settings()
_local_hosts = ["127.0.0.1", "localhost", "[::1]"]
_local_hosts += [f"{h}:*" for h in _local_hosts]
mcp_app = mcp.streamable_http_app(
    streamable_http_path="/mcp",
    stateless_http=True,
    json_response=True,
    transport_security=TransportSecuritySettings(
        # DNS-rebinding protection: only these Host headers may call /mcp.
        allowed_hosts=_local_hosts + _settings.mcp_allowed_hosts,
        allowed_origins=[f"http://{h}" for h in _local_hosts]
        + [f"https://{h}" for h in _settings.mcp_allowed_hosts],
    ),
)


@contextlib.asynccontextmanager
async def lifespan(_: FastAPI):
    async with mcp.session_manager.run():
        yield


app = FastAPI(
    title="Invoka API",
    version="0.2.0",
    description="Services you call by their ENS name.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class RunFromUrlsRequest(BaseModel):
    file_urls: list[str] = Field(min_length=1)
    noise_threshold_percent: float | None = None
    include_result: bool = False
    payment_tx: str | None = None
    payer: str | None = None
    goal: str | None = None


@app.exception_handler(PaymentRequired)
async def payment_required(_, exc: PaymentRequired) -> JSONResponse:
    """HTTP 402 with what to pay, so clients (and agents) can pay and retry."""
    return JSONResponse(status_code=402, content={"detail": str(exc), "payment": exc.requirements})


def _service(label: str) -> Service:
    service = SERVICES.get(label)
    if service is None:
        raise HTTPException(status_code=404, detail=f"Unknown service '{label}'.")
    return service


@app.get("/healthcheck")
async def healthcheck() -> dict[str, str]:
    return {"status": "OK"}


@app.get("/services")
async def services() -> list[dict[str, Any]]:
    settings = get_settings()
    return [manifest(s, settings) for s in SERVICES.values()]


@app.get("/services/{label}")
async def service_manifest(label: str) -> dict[str, Any]:
    return manifest(_service(label), get_settings())


@app.get("/services/{label}/quote")
async def service_quote(label: str) -> dict[str, Any]:
    """Price and where to pay. `payment` is null when the service is free."""
    service = _service(label)
    return {"service": manifest(service, get_settings())["name"], "payment": payment_info(service, get_settings())}


@app.get("/services/{label}/reports")
async def service_reports(label: str, limit: int = 50) -> dict[str, Any]:
    service = _service(label)
    settings = get_settings()
    all_reports = list_reports(settings, label=service.label, limit=None)
    return {"stats": stats(all_reports), "reports": all_reports[: max(1, min(limit, 200))]}


@app.post("/services/{label}/run")
async def run_upload(
    label: str,
    files: Annotated[list[UploadFile], File(...)],
    noise_threshold_percent: Annotated[float | None, Form()] = None,
    payment_tx: Annotated[str | None, Form()] = None,
    payer: Annotated[str | None, Form()] = None,
    goal: Annotated[str | None, Form()] = None,
) -> dict[str, Any]:
    """Run a service on uploaded files (used by the web UI). Returns report + full result.

    When payments are on, `payment_tx` must pay this service (see /quote); `payer`,
    if given, must be the wallet that sent it.
    """
    service = _service(label)
    settings = get_settings()
    noise = noise_threshold_percent if noise_threshold_percent is not None else settings.default_noise_threshold_percent
    try:
        validate_file_count(service, len(files))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    paths: list[Path] = []
    names: list[str] = []
    try:
        for i, upload in enumerate(files):
            name = safe_filename(upload.filename or "", f"file_{i}.mzML")
            path = temp_path(name)
            paths.append(path)
            names.append(name)
            with open(path, "wb") as fh:
                while chunk := await upload.read(65536):
                    fh.write(chunk)
        report, output = await execute(service, paths, names, noise, settings, payment_tx, payer, goal)
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
    return {"report": report, "result": output}


@app.post("/services/{label}/run-from-urls")
async def run_from_urls(label: str, body: RunFromUrlsRequest) -> dict[str, Any]:
    """Run a service on public file URLs (used by agents). Returns the report."""
    service = _service(label)
    settings = get_settings()
    noise = body.noise_threshold_percent if body.noise_threshold_percent is not None else settings.default_noise_threshold_percent
    try:
        report, output = await execute_from_urls(
            service, body.file_urls, noise, settings, body.payment_tx, body.payer, body.goal
        )
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"report": report, "result": output} if body.include_result else {"report": report}


@app.get("/reports/{report_id}")
async def report(report_id: str) -> dict[str, Any]:
    found = load_report(get_settings(), report_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return found


@app.get("/reports/{report_id}/result")
async def report_result(report_id: str) -> FileResponse:
    path = load_result_path(get_settings(), report_id)
    if path is None:
        raise HTTPException(status_code=404, detail="Result not found.")
    return FileResponse(path, media_type="application/json")


@app.get("/reports/{report_id}/ai-report")
async def get_ai_report(report_id: str) -> dict[str, Any]:
    found = load_ai_report(get_settings(), report_id)
    if found is None:
        raise HTTPException(status_code=404, detail="No AI report for this run yet.")
    return found


@app.post("/reports/{report_id}/ai-report")
async def create_ai_report(report_id: str) -> dict[str, Any]:
    """Write the AI report for a run (once; later calls return the stored one)."""
    settings = get_settings()
    found = load_report(settings, report_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    try:
        return await write_ai_report(settings, found)
    except AIReportError as exc:
        status = 503 if not settings.ai_enabled else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.get("/ens/records")
async def ens_record_set() -> dict[str, Any]:
    """The ENS text records for the parent name and every service subname."""
    return ens_records(get_settings())


# MCP (streamable HTTP) at /mcp. Mounted last so the routes above take priority.
app.mount("/", mcp_app)
