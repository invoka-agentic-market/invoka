"""HTTP API: analysis services that are published as ENS names."""

from __future__ import annotations

import contextlib
import logging
from pathlib import Path
from typing import Annotated, Any

import httpx
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel, Field

from app.ai_report import AIReportError, load_ai_report, write_ai_report
from app.config import get_settings
from app.mcp_server import mcp
from app.payments import HEADER_REQUIRED, HEADER_RESPONSE, PaymentRequired, encode_header, settlement_header
from app.reports import list_reports, load_report, load_result_path, stats
from app.runner import charge, execute, execute_from_urls, safe_filename, temp_path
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
    expose_headers=[HEADER_REQUIRED, HEADER_RESPONSE],
)


class RunFromUrlsRequest(BaseModel):
    file_urls: list[str] = Field(min_length=1)
    noise_threshold_percent: float | None = None
    include_result: bool = False
    goal: str | None = None
    # The signed-in person the run is for (their agent pays).
    user: str | None = None


@app.exception_handler(PaymentRequired)
async def payment_required(_, exc: PaymentRequired) -> JSONResponse:
    """x402: HTTP 402 with a PAYMENT-REQUIRED header (and the same object in the body)."""
    headers = {HEADER_REQUIRED: encode_header(exc.required)} if exc.required else {}
    return JSONResponse(status_code=402, content={"detail": str(exc), **exc.required}, headers=headers)


def _paid_response(body: dict[str, Any], report: dict[str, Any]) -> JSONResponse:
    """200 with the x402 PAYMENT-RESPONSE header when the run was paid."""
    payment = report.get("payment")
    headers = {HEADER_RESPONSE: settlement_header(payment)} if payment and payment.get("tx") else {}
    return JSONResponse(content=body, headers=headers)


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
    files: Annotated[list[UploadFile] | None, File()] = None,
    noise_threshold_percent: Annotated[float | None, Form()] = None,
    goal: Annotated[str | None, Form()] = None,
    user: Annotated[str | None, Form()] = None,
    payment_signature: Annotated[str | None, Header(alias="PAYMENT-SIGNATURE")] = None,
) -> JSONResponse:
    """Run a service on uploaded files. Returns report + full result.

    Paid services use x402: without a PAYMENT-SIGNATURE header the reply is 402
    with a PAYMENT-REQUIRED header (even with no files, so agents can ask the
    price cheaply before uploading).
    """
    service = _service(label)
    settings = get_settings()
    resource = f"{settings.public_url}/services/{label}/run"
    if settings.payments_enabled and not payment_signature:
        await charge(service, settings, None, resource)  # raises PaymentRequired (402)
    noise = noise_threshold_percent if noise_threshold_percent is not None else settings.default_noise_threshold_percent
    files = files or []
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
        report, output = await execute(
            service, paths, names, noise, settings, payment_signature, resource, goal, user
        )
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    finally:
        for path in paths:
            path.unlink(missing_ok=True)
    return _paid_response({"report": report, "result": output}, report)


@app.post("/services/{label}/run-from-urls")
async def run_from_urls(
    label: str,
    body: RunFromUrlsRequest,
    payment_signature: Annotated[str | None, Header(alias="PAYMENT-SIGNATURE")] = None,
) -> JSONResponse:
    """Run a service on public file URLs (used by agents). Returns the report. x402 when paid."""
    service = _service(label)
    settings = get_settings()
    resource = f"{settings.public_url}/services/{label}/run-from-urls"
    noise = body.noise_threshold_percent if body.noise_threshold_percent is not None else settings.default_noise_threshold_percent
    try:
        report, output = await execute_from_urls(
            service, body.file_urls, noise, settings, payment_signature, resource, body.goal, body.user
        )
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    body_out = {"report": report, "result": output} if body.include_result else {"report": report}
    return _paid_response(body_out, report)


@app.get("/users/{address}/reports")
async def user_reports(address: str, limit: int = 100) -> dict[str, Any]:
    """Every run done for a signed-in user (the web app shows them as "My analyses")."""
    if not (address.startswith("0x") and len(address) == 42):
        raise HTTPException(status_code=400, detail="Not an address.")
    found = list_reports(get_settings(), user=address, limit=max(1, min(limit, 500)))
    return {"user": address.lower(), "reports": found}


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
