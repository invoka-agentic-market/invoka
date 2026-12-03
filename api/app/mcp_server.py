"""MCP endpoint (agent-endpoint[mcp] on ENS) so AI agents can call the services."""

from __future__ import annotations

from typing import Any

from mcp.server.mcpserver import MCPServer

from app.config import get_settings
from app.reports import list_reports, load_report
from app.runner import execute_from_urls
from app.services import SERVICES, ens_name, manifest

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
    service: str, file_urls: list[str], noise_threshold_percent: float = 2.5
) -> dict[str, Any]:
    """Run a service on public mzML file URLs.

    service: the service label (e.g. "gcms-profile") or its full ENS name.
    file_urls: http(s) URLs of .mzML or .mzML.gz files.
    Returns a report with a summary, input/result hashes and a result_url
    where the full result JSON can be downloaded.
    """
    settings = get_settings()
    label = service.split(".", 1)[0]
    svc = SERVICES.get(label)
    if svc is None or service not in (label, ens_name(svc, settings)):
        raise ValueError(f"Unknown service '{service}'. Known: {', '.join(SERVICES)}")
    report, _ = await execute_from_urls(svc, file_urls, noise_threshold_percent, settings)
    return report


@mcp.tool()
def get_reports(service: str, limit: int = 10) -> list[dict[str, Any]]:
    """Past run reports of a service (label or ENS name), newest first."""
    label = service.split(".", 1)[0]
    return list_reports(get_settings(), label=label, limit=max(1, min(limit, 50)))


@mcp.tool()
def get_report(report_id: str) -> dict[str, Any]:
    """One report by id."""
    report = load_report(get_settings(), report_id)
    if report is None:
        raise ValueError(f"Report '{report_id}' not found.")
    return report
