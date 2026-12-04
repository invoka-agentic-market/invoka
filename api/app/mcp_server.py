"""MCP endpoint (agent-endpoint[mcp] on ENS) so AI agents can call the services."""

from __future__ import annotations

from typing import Any

from mcp.server.mcpserver import MCPServer

from app.ai_report import AIReportError, write_ai_report
from app.config import get_settings
from app.reports import list_reports, load_report
from app.runner import execute_from_urls
from app.payments import PaymentRequired
from app.services import SERVICES, ens_name, manifest, payment_info

mcp = MCPServer(
    name="invoka",
    instructions=(
        "Invoka services. Each service is also an ENS name "
        "(e.g. gcms-profile.<parent>.eth). Inputs are public URLs to mzML files. "
        "Check a service's past reports before trusting it."
    ),
)


@mcp.tool()
def list_services() -> list[dict[str, Any]]:
    """List the analysis services this server runs, with their ENS names and inputs."""
    settings = get_settings()
    return [manifest(s, settings) for s in SERVICES.values()]


@mcp.tool()
async def run_service(
    service: str,
    file_urls: list[str],
    noise_threshold_percent: float = 2.5,
    payment_signature: str | None = None,
    goal: str | None = None,
) -> dict[str, Any]:
    """Run a service on public mzML file URLs.

    service: the service label (e.g. "gcms-profile") or its full ENS name.
    file_urls: http(s) URLs of .mzML or .mzML.gz files.
    payment_signature: x402 PaymentPayload, base64-encoded (the PAYMENT-SIGNATURE
      header value). Call quote first: it returns the x402 requirements to sign.
    goal: what the user wants to learn; used by the AI-written report.
    Returns a report with a summary, input/result hashes and a result_url
    where the full result JSON can be downloaded.
    """
    settings = get_settings()
    label = service.split(".", 1)[0]
    svc = SERVICES.get(label)
    if svc is None or service not in (label, ens_name(svc, settings)):
        raise ValueError(f"Unknown service '{service}'. Known: {', '.join(SERVICES)}")
    try:
        report, _ = await execute_from_urls(
            svc,
            file_urls,
            noise_threshold_percent,
            settings,
            payment_signature,
            f"{settings.public_url}/services/{label}/run-from-urls",
            goal=goal,
        )
    except PaymentRequired as exc:
        raise ValueError(f"{exc} x402 PaymentRequired: {exc.required}") from exc
    return report


@mcp.tool()
def quote(service: str) -> dict[str, Any]:
    """Price of one run and the x402 requirements to sign (null payment means free)."""
    settings = get_settings()
    svc = SERVICES.get(service.split(".", 1)[0])
    if svc is None:
        raise ValueError(f"Unknown service '{service}'.")
    return {"service": ens_name(svc, settings), "payment": payment_info(svc, settings)}


@mcp.tool()
def get_reports(service: str, limit: int = 10) -> list[dict[str, Any]]:
    """Past run reports of a service (label or ENS name), newest first."""
    label = service.split(".", 1)[0]
    return list_reports(get_settings(), label=label, limit=max(1, min(limit, 50)))


@mcp.tool()
async def ai_report(report_id: str) -> dict[str, Any]:
    """Plain-language report for a run (written once by the configured AI model)."""
    settings = get_settings()
    found = load_report(settings, report_id)
    if found is None:
        raise ValueError(f"Report '{report_id}' not found.")
    try:
        return await write_ai_report(settings, found)
    except AIReportError as exc:
        raise ValueError(str(exc)) from exc


@mcp.tool()
def get_report(report_id: str) -> dict[str, Any]:
    """One report by id."""
    report = load_report(get_settings(), report_id)
    if report is None:
        raise ValueError(f"Report '{report_id}' not found.")
    return report
