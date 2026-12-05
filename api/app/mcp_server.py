"""MCP endpoint (agent-endpoint[mcp] on ENS) so AI agents can call the services."""

from __future__ import annotations

from typing import Any

from mcp.server.mcpserver import MCPServer

from app.ai_report import AIReportError, read_ai_report, write_ai_report
from app.config import Settings, get_settings
from app.demo import demo_reports, read_demo, run_demo as run_sample
from app.reports import list_reports, load_report, public_report, runs_are_private
from app.runner import execute_from_urls, execute_input
from app.payments import PaymentRequired
from app.services import Service, available_services, ens_name, manifest, payment_info

mcp = MCPServer(
    name="invoka",
    instructions=(
        "Invoka services. Each service is also an ENS name "
        "(e.g. gcms-profile.<parent>.eth). Use list_services for each service's "
        "supported inputs and get_reports for previous results. File services take "
        "file_urls; text services such as explain-tx take input={...} instead."
    ),
)


@mcp.tool()
def list_services() -> list[dict[str, Any]]:
    """List the analysis services this server runs, with their ENS names and inputs."""
    settings = get_settings()
    return [manifest(s, settings) for s in available_services(settings).values()]


def _service(name: str, settings: Settings) -> Service:
    label = name.split(".", 1)[0]
    service = available_services(settings).get(label)
    if service is None or name not in (label, ens_name(service, settings)):
        raise ValueError(f"Unknown service '{name}'.")
    return service


async def run_service(
    service: str,
    file_urls: list[str] | None = None,
    noise_threshold_percent: float = 2.5,
    payment_signature: str | None = None,
    goal: str | None = None,
    input: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run a service on public file URLs, or on a JSON input for text services.

    service: the service label (e.g. "gcms-profile", "explain-tx") or its full ENS name.
    file_urls: http(s) URLs of the input files (.mzML, .mzML.gz, or a CSV/XLSX table for ld50-fit).
    input: for text services instead of files, e.g. explain-tx:
      {"tx_hash": "0x…", "chain": "base-sepolia"} (chain is optional: ethereum, base,
      sepolia or base-sepolia; empty means look on all of them).
    payment_signature: x402 PaymentPayload, base64-encoded (the PAYMENT-SIGNATURE
      header value). Call quote first: it returns the x402 requirements to sign.
    goal: what the user wants to learn; used by the AI-written report.
    Returns a report with a summary, input/result hashes and a result_url
    where the full result JSON can be downloaded.
    """
    settings = get_settings()
    svc = _service(service, settings)
    try:
        if svc.takes_text:
            report, _ = await execute_input(
                svc,
                input or {},
                settings,
                payment_signature,
                f"{settings.public_url}/services/{svc.label}/run-input",
                goal=goal,
            )
            return report
        report, _ = await execute_from_urls(
            svc,
            file_urls or [],
            noise_threshold_percent,
            settings,
            payment_signature,
            f"{settings.public_url}/services/{svc.label}/run-from-urls",
            goal=goal,
        )
    except PaymentRequired as exc:
        raise ValueError(f"{exc} x402 PaymentRequired: {exc.required}") from exc
    return report


async def run_demo(service: str = "gcms-profile") -> dict[str, Any]:
    """Analyze Invoka's bundled synthetic GC-MS sample and return its persisted report."""
    settings = get_settings()
    if not settings.demo_only:
        raise ValueError("The bundled sample is available in demo mode.")
    _service(service, settings)
    return (await run_sample(settings))["report"]


mcp.tool()(run_demo if get_settings().demo_only else run_service)


@mcp.tool()
def quote(service: str) -> dict[str, Any]:
    """Price of one run and the x402 requirements to sign (null payment means free)."""
    settings = get_settings()
    svc = _service(service, settings)
    return {"service": ens_name(svc, settings), "payment": payment_info(svc, settings)}


@mcp.tool()
async def get_reports(service: str, limit: int = 10) -> list[dict[str, Any]]:
    """Past run reports of a service (label or ENS name), newest first."""
    settings = get_settings()
    label = _service(service, settings).label
    if settings.demo_only:
        return (await demo_reports(settings))["reports"]
    found = await list_reports(settings, label=label, limit=max(1, min(limit, 50)))
    return [public_report(r) for r in found] if runs_are_private(settings) else found


@mcp.tool()
async def ai_report(report_id: str, mode: str = "standard") -> dict[str, Any]:
    """Read a plain-language report. Local mode can also generate one.

    mode: "standard" (fast model) or "deep" (reasoning model, slower, when configured).
    """
    settings = get_settings()
    if runs_are_private(settings) and await read_demo(settings, report_id) is None:
        raise ValueError("Runs are private to their owner: read yours in the signed-in web app.")
    if settings.demo_only or settings.hosted_demo:
        existing = await read_ai_report(settings, report_id, mode)
        if existing is None:
            raise ValueError("No AI report for this run yet. Generate it from the signed-in web app.")
        return existing
    found = await load_report(settings, report_id)
    if found is None:
        raise ValueError(f"Report '{report_id}' not found.")
    try:
        return await write_ai_report(settings, found, mode)
    except AIReportError as exc:
        raise ValueError(str(exc)) from exc


@mcp.tool()
async def get_report(report_id: str) -> dict[str, Any]:
    """One report by id."""
    settings = get_settings()
    if settings.demo_only:
        bundle = await read_demo(settings, report_id)
        report = bundle["report"] if bundle else None
    else:
        report = await load_report(settings, report_id)
        if report is not None and runs_are_private(settings):
            report = public_report(report)
    if report is None:
        raise ValueError(f"Report '{report_id}' not found.")
    return report
