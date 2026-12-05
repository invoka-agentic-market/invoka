"""HTTP API: analysis services that are published as ENS names."""

from __future__ import annotations

import contextlib
import hmac
import logging
import re
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from mcp.server.transport_security import TransportSecuritySettings
from pydantic import BaseModel, Field
from vercel.blob import BlobError

from app import a2a
from app.ai_report import MODES, AIModeUnavailable, AIReportError, read_ai_report, write_ai_report
from app.config import get_settings
from app.demo import demo_reports, read_demo, run_demo
from app.mcp_server import mcp
from app.payments import HEADER_REQUIRED, HEADER_RESPONSE, PaymentRequired, encode_header, settlement_header
from app.private_analysis import InvalidSample, run_private_sample
from app.reports import list_reports, load_report, load_result, public_report, runs_are_private, stats
from app.runner import charge, execute, execute_from_uploads, execute_from_urls, execute_input, safe_filename, temp_path
from app.services import Service, available_services, ens_records, manifest, payment_info, validate_file_count

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("invoka-api")

_settings = get_settings()
_local_hosts = ["127.0.0.1", "localhost", "[::1]"]
_local_hosts += [f"{h}:*" for h in _local_hosts]
_public_host = urlparse(_settings.public_url).netloc
_allowed_hosts = [*_settings.mcp_allowed_hosts, _public_host]
mcp_app = mcp.streamable_http_app(
    streamable_http_path="/mcp",
    stateless_http=True,
    json_response=True,
    transport_security=TransportSecuritySettings(
        # DNS-rebinding protection: only these Host headers may call /mcp.
        allowed_hosts=_local_hosts + _allowed_hosts,
        allowed_origins=[f"http://{h}" for h in _local_hosts]
        + [f"https://{h}" for h in _allowed_hosts],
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


@app.middleware("http")
async def restrict_demo_inputs(request: Request, call_next) -> Response:
    # Refuse file routes before FastAPI attempts to parse their request bodies.
    path = request.url.path.rstrip("/")
    if (
        request.method == "POST" and get_settings().demo_only
        and path.startswith("/services/") and path.rsplit("/", 1)[-1] in {"run", "run-from-urls", "run-input"}
    ):
        return JSONResponse(status_code=403, content={"detail": "Use the bundled sample at /services/gcms-profile/run-demo."})
    return await call_next(request)


class RunFromUrlsRequest(BaseModel):
    # Public file URLs (agents), or pathnames of the user's own uploads (hosted web app).
    file_urls: list[str] = Field(default_factory=list)
    uploads: list[str] = Field(default_factory=list)
    noise_threshold_percent: float | None = None
    include_result: bool = False
    goal: str | None = None
    # The signed-in person the run is for (their agent pays).
    user: str | None = None


class RunInputRequest(BaseModel):
    # The service's fields, e.g. {"tx_hash": "0x…", "chain": "base"} for explain-tx.
    input: dict[str, Any] = Field(default_factory=dict)
    include_result: bool = True
    goal: str | None = None
    user: str | None = None


def _no_files(service: Service) -> None:
    """Text-input services refuse the file routes before anything is charged."""
    if service.takes_text:
        try:
            validate_file_count(service, 0)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc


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


@app.exception_handler(BlobError)
async def demo_storage_unavailable(_: Request, exc: BlobError) -> JSONResponse:
    logger.warning("Report storage error: %s", type(exc).__name__)
    return JSONResponse(status_code=503, content={"detail": "Report storage is temporarily unavailable."})


def _service(label: str) -> Service:
    service = available_services(get_settings()).get(label)
    if service is None:
        raise HTTPException(status_code=404, detail=f"Unknown service '{label}'.")
    return service


@app.get("/healthcheck")
async def healthcheck() -> dict[str, str]:
    return {"status": "OK"}


@app.get("/services")
async def services() -> list[dict[str, Any]]:
    settings = get_settings()
    return [manifest(s, settings) for s in available_services(settings).values()]


@app.get("/services/{label}")
async def service_manifest(label: str) -> dict[str, Any]:
    return manifest(_service(label), get_settings())


@app.get("/services/{label}/quote")
async def service_quote(label: str) -> dict[str, Any]:
    """Price and where to pay. `payment` is null when the service is free."""
    service = _service(label)
    return {"service": manifest(service, get_settings())["name"], "payment": payment_info(service, get_settings())}


@app.get("/services/{label}/.well-known/agent-card.json")
async def a2a_agent_card(label: str) -> dict[str, Any]:
    """A2A Agent Card of one service (published on ENS as agent-endpoint[a2a])."""
    return a2a.agent_card(_service(label), get_settings())


@app.post("/services/{label}/a2a")
async def a2a_endpoint(
    label: str, request: Request, a2a_version: Annotated[str | None, Header(alias="A2A-Version")] = None
) -> JSONResponse:
    """A2A JSON-RPC: SendMessage (quote, run, x402 payment), GetTask, CancelTask. Also answers 0.3 names."""
    service = _service(label)
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse(a2a.rpc_error(None, -32700, "Parse error: the body is not JSON."))
    return JSONResponse(await a2a.handle(service, get_settings(), body, a2a_version))


@app.get("/services/{label}/reports")
async def service_reports(label: str, request: Request, limit: int = 50) -> dict[str, Any]:
    service = _service(label)
    settings = get_settings()
    if settings.demo_only:
        return await demo_reports(settings)
    all_reports = await list_reports(settings, label=service.label, limit=None)
    shown = all_reports[: max(1, min(limit, 200))]
    if not _full_access(settings, request):
        shown = [public_report(r) for r in shown]
    return {"stats": stats(all_reports), "reports": shown}


@app.post("/services/{label}/run-demo")
async def run_bundled_sample(label: str) -> dict[str, Any]:
    """Free: profile Invoka's bundled synthetic sample (works in every mode)."""
    settings = get_settings()
    _service(label)
    return await run_demo(settings)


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
    _no_files(service)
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
    _no_files(service)
    settings = get_settings()
    resource = f"{settings.public_url}/services/{label}/run-from-urls"
    noise = body.noise_threshold_percent if body.noise_threshold_percent is not None else settings.default_noise_threshold_percent
    if bool(body.file_urls) == bool(body.uploads):
        raise HTTPException(status_code=400, detail="Send either file_urls or uploads.")
    try:
        if body.uploads:
            report, output = await execute_from_uploads(
                service, body.uploads, noise, settings, payment_signature, resource, body.goal, body.user
            )
        else:
            report, output = await execute_from_urls(
                service, body.file_urls, noise, settings, payment_signature, resource, body.goal, body.user
            )
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    body_out = {"report": report, "result": output} if body.include_result else {"report": report}
    return _paid_response(body_out, report)


@app.post("/services/{label}/run-input")
async def run_input(
    label: str,
    body: RunInputRequest,
    payment_signature: Annotated[str | None, Header(alias="PAYMENT-SIGNATURE")] = None,
) -> JSONResponse:
    """Run a text-input service (no files), e.g. explain-tx with {"input": {"tx_hash": "0x…"}}.

    Paid services use x402: without PAYMENT-SIGNATURE the reply is 402 with PAYMENT-REQUIRED,
    even for an empty body, so agents can ask the price first.
    """
    service = _service(label)
    settings = get_settings()
    if not service.takes_text:
        raise HTTPException(status_code=400, detail=f"{label} takes files: use /services/{label}/run-from-urls.")
    resource = f"{settings.public_url}/services/{label}/run-input"
    if settings.payments_enabled and not payment_signature:
        await charge(service, settings, None, resource)  # raises PaymentRequired (402)
    try:
        report, output = await execute_input(
            service, body.input, settings, payment_signature, resource, body.goal, body.user
        )
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    body_out = {"report": report, "result": output} if body.include_result else {"report": report}
    return _paid_response(body_out, report)


@app.get("/users/{address}/reports")
async def user_reports(address: str, request: Request, limit: int = 100) -> dict[str, Any]:
    """Every run done for a signed-in user (the web app shows them as "My analyses")."""
    if not (address.startswith("0x") and len(address) == 42):
        raise HTTPException(status_code=400, detail="Not an address.")
    if not _full_access(get_settings(), request):
        raise HTTPException(status_code=403, detail=PRIVATE_DETAIL)
    found = await list_reports(get_settings(), user=address, limit=max(1, min(limit, 500)))
    return {"user": address.lower(), "reports": found}


PRIVATE_DETAIL = "Runs are private to their owner: sign in on the web app to read yours."


def _full_access(settings, request: Request) -> bool:
    """May this caller read a run's content (owner, question, summary, result)?

    A local API with no internal secret serves one person, so yes. Otherwise only the web
    app's server, which sends the shared secret and checks the signed-in owner itself.
    """
    if not runs_are_private(settings):
        return True
    secret = settings.internal_api_secret
    supplied = request.headers.get("x-invoka-internal-token", "")
    return bool(secret) and hmac.compare_digest(secret.encode(), supplied.encode())


async def _find_report(settings, report_id: str) -> dict[str, Any] | None:
    """A paid/user run, or the bundled-sample run."""
    if not settings.demo_only and (found := await load_report(settings, report_id)):
        return found
    bundle = await read_demo(settings, report_id)
    return bundle["report"] if bundle else None


@app.get("/reports/{report_id}")
async def report(report_id: str, request: Request) -> dict[str, Any]:
    settings = get_settings()
    if not settings.demo_only and (found := await load_report(settings, report_id)):
        return found if _full_access(settings, request) else public_report(found)
    bundle = await read_demo(settings, report_id)
    if bundle is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return bundle["report"]


@app.get("/reports/{report_id}/result")
async def report_result(report_id: str, request: Request) -> Response:
    settings = get_settings()
    if not settings.demo_only and (body := await load_result(settings, report_id)) is not None:
        if not _full_access(settings, request):
            raise HTTPException(status_code=403, detail=PRIVATE_DETAIL)
        return Response(content=body, media_type="application/json")
    bundle = await read_demo(settings, report_id)
    if bundle is None:
        raise HTTPException(status_code=404, detail="Result not found.")
    return JSONResponse(bundle["result"])


def _mode(mode: str | None) -> str | None:
    if mode is not None and mode not in MODES:
        raise HTTPException(status_code=400, detail=f"Unknown report mode '{mode}'. Use one of: {', '.join(MODES)}.")
    return mode


@app.get("/ai/models")
async def ai_models() -> dict[str, Any]:
    """Which models can write AI reports (the web app lets the user pick one)."""
    providers = get_settings().ai_providers
    return {"modes": [{"mode": m, "model": providers[m][2]} for m in MODES if m in providers]}


@app.get("/reports/{report_id}/ai-report")
async def get_ai_report(report_id: str, request: Request, mode: str | None = None) -> dict[str, Any]:
    settings = get_settings()
    if not _full_access(settings, request) and await read_demo(settings, report_id) is None:
        raise HTTPException(status_code=403, detail=PRIVATE_DETAIL)
    found = await read_ai_report(settings, report_id, _mode(mode))
    if found is None:
        raise HTTPException(status_code=404, detail="No AI report for this run yet.")
    return found


@app.post("/reports/{report_id}/ai-report")
async def create_ai_report(report_id: str, request: Request, mode: str = "standard") -> dict[str, Any]:
    """Write the AI report for a run with the chosen model (once per model; later calls return the stored one)."""
    settings = get_settings()
    _mode(mode)
    if settings.demo_only or settings.hosted_demo:
        # Public deployments: only the signed-in web app may spend AI credits.
        secret = settings.internal_api_secret
        supplied = request.headers.get("x-invoka-internal-token", "")
        if not secret or not hmac.compare_digest(secret.encode(), supplied.encode()):
            raise HTTPException(status_code=403, detail="Generate AI reports from the signed-in web app.")
    found = await _find_report(settings, report_id)
    if found is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    try:
        return await write_ai_report(settings, found, mode)
    except AIReportError as exc:
        status = 503 if isinstance(exc, AIModeUnavailable) else 502
        raise HTTPException(status_code=status, detail=str(exc)) from exc


@app.get("/ens/records")
async def ens_record_set() -> dict[str, Any]:
    """The ENS text records for the parent name and every service subname."""
    return ens_records(get_settings())


@app.post("/internal/analyses/{owner}/{job_id}")
async def analyze_private_upload(owner: str, job_id: str, request: Request) -> dict[str, Any]:
    """Process one owner-scoped upload using the trusted Next.js service."""
    settings = get_settings()
    secret = settings.internal_api_secret
    supplied = request.headers.get("x-invoka-internal-token", "")
    if not settings.hosted_demo or not secret or not hmac.compare_digest(secret.encode(), supplied.encode()):
        raise HTTPException(status_code=403, detail="Use the wallet-signed private upload flow.")
    if not re.fullmatch(r"0x[0-9a-f]{40}", owner) or not re.fullmatch(r"[0-9]{13}[0-9a-f]{20}", job_id):
        raise HTTPException(status_code=404, detail="Analysis not found.")
    try:
        report = await run_private_sample(settings, owner, job_id)
    except InvalidSample as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if report is None:
        raise HTTPException(status_code=404, detail="The uploaded sample is not available yet.")
    return report


# MCP (streamable HTTP) at /mcp. Mounted last so the routes above take priority.
app.mount("/", mcp_app)
