"""Service catalog: each analysis service is published as one ENS subname.

`gcms-profile` becomes `gcms-profile.<ENS_PARENT_NAME>`, and so on. The records
that describe a service on ENS are built here, so the API and its ENS records
can never disagree.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.ai_report import AIReportError, short_ai_summary
from app.config import Settings
from app.payments import X402_VERSION, accepts
from app.doseresponse import analyze_dose_response_files
from app.gcms import analyze_gcms_files
from app.library import identify_peaks, library_info
from app.pubchem import add_pubchem_results
from app.txexplain import CHAINS, explain_transaction, normalize_chain, normalize_hash, summarize_tx

# Prefix for our own ENS text record keys (reverse-domain style).
# Change it together with the project name.
RECORD_PREFIX = "xyz.invoka"
DEMO_LABEL = "gcms-profile"

_APP_DIR = Path(__file__).resolve().parent
# The library sidecar holds the spectral library file's sha256 (library.py refuses a file that
# does not match it), so this hash also pins the library version.
_CODE_FILES = (
    "gcms.py", "comparison.py", "mona.py", "pubchem.py", "services.py", "library.py",
    "doseresponse.py", "txexplain.py", "spectral_library/gcms_ei_library.json",
)


@dataclass(frozen=True)
class InputField:
    """One value a text-input service takes (instead of files)."""

    name: str
    description: str
    required: bool = True
    enum: tuple[str, ...] = ()
    example: str = ""


@dataclass(frozen=True)
class Service:
    label: str
    title: str
    description: str
    min_files: int
    max_files: int
    identify: bool = False
    # Price per run, in the payment token (USDC). Charged only when payments are enabled.
    price: str = "0.50"
    # Which analysis runs behind this name, and what it eats.
    kind: str = "gcms"
    input_format: str = "mzML or mzML.gz"
    # What to call the input in messages and ENS records.
    input_type: str = "mzML"
    # Text-input services (no files): the JSON fields of {"input": {...}}.
    fields: tuple[InputField, ...] = ()

    @property
    def file_word(self) -> str:
        return "mzML file" if self.kind == "gcms" else "data file"

    @property
    def takes_text(self) -> bool:
        return bool(self.fields)


SERVICES: dict[str, Service] = {
    s.label: s
    for s in (
        Service(
            label="gcms-profile",
            title="GC-MS peak profile",
            description=(
                "Detects and integrates chromatographic peaks in one GC-MS run "
                "and returns a peak table with retention times and area %."
            ),
            min_files=1,
            max_files=1,
        ),
        Service(
            label="gcms-identify",
            title="GC-MS compound identification",
            description=(
                "Detects peaks in one GC-MS run and matches their mass spectra "
                "against a local copy of the MassBank of North America (MoNA) GC-MS library."
            ),
            min_files=1,
            max_files=1,
            identify=True,
            price="1.00",
        ),
        Service(
            label="gcms-compare",
            title="GC-MS sample comparison",
            description=(
                "Compares two or more GC-MS runs: retention-time alignment, TIC "
                "correlation, matched peaks, spectral PCA and a similarity verdict."
            ),
            min_files=2,
            max_files=10,
            price="1.00",
        ),
        Service(
            label="ld50-fit",
            title="LD50 / LC50 dose-response fit",
            description=(
                "Fits a dose-response curve to counted outcomes (probit and logit) and "
                "estimates the dose or concentration at 50% effect, with a 95% confidence "
                "interval, a goodness-of-fit check and Abbott's control correction."
            ),
            min_files=1,
            max_files=6,
            kind="doseresponse",
            input_format="CSV, TSV or Excel (.xlsx) table",
            input_type="table",
        ),
        Service(
            label="explain-tx",
            title="Explain a transaction",
            description=(
                "Explains one EVM transaction in plain English: who sent what to whom, the decoded "
                "function call, token transfers with symbols and amounts, ENS names, status and fee. "
                "Ethereum, Base, Sepolia and Base Sepolia."
            ),
            min_files=0,
            max_files=0,
            price="0.05",
            kind="txexplain",
            input_format="transaction hash (+ optional chain)",
            input_type="text",
            fields=(
                InputField("tx_hash", "Transaction hash: 0x followed by 64 hex characters.",
                           example="0x4779ae8c84da78d5250a0fd0eaf5c2746dfc42c24bcc5048b9d9032bfd837616"),
                InputField("chain", "Which chain. Leave empty to look on all of them.", required=False,
                           enum=tuple(CHAINS), example="base-sepolia"),
            ),
        ),
    )
}


def available_services(settings: Settings) -> dict[str, Service]:
    return {DEMO_LABEL: SERVICES[DEMO_LABEL]} if settings.demo_only else SERVICES


def code_sha256() -> str:
    """Hash of the analysis code. Published on ENS so anyone can check what a name runs."""
    digest = hashlib.sha256()
    for name in _CODE_FILES:
        digest.update(name.encode())
        digest.update((_APP_DIR / name).read_bytes())
    return digest.hexdigest()


def ens_name(service: Service, settings: Settings) -> str:
    return f"{service.label}.{settings.ens_parent_name}"


def service_urls(service: Service, settings: Settings) -> dict[str, str]:
    base = f"{settings.public_url}/services/{service.label}"
    urls = {
        "manifest": base,
        "run": f"{base}/run-demo" if settings.demo_only else f"{base}/run",
        "reports": f"{base}/reports",
        "mcp": f"{settings.public_url}/mcp",
        "a2a": f"{base}/a2a",
        "a2a_card": f"{base}/.well-known/agent-card.json",
    }
    if settings.demo_only:
        return urls
    if service.takes_text:
        # No files: one JSON route, {"input": {...}}.
        urls["run"] = urls["run_input"] = f"{base}/run-input"
    else:
        urls["run_from_urls"] = f"{base}/run-from-urls"
    return urls


def input_spec(service: Service) -> dict[str, Any]:
    """JSON schema-ish description of a text-input service's fields."""
    return {
        f.name: {
            "type": "string",
            "required": f.required,
            "description": f.description,
            **({"enum": list(f.enum)} if f.enum else {}),
            **({"example": f.example} if f.example else {}),
        }
        for f in service.fields
    }


def validate_text_input(service: Service, raw: Any) -> dict[str, str]:
    """The normalized {"field": value} of a text-input service. Raises ValueError."""
    if not isinstance(raw, dict):
        raise ValueError(f"{service.label} takes a JSON object: {{\"input\": {{{', '.join(f.name for f in service.fields)}}}}}.")
    unknown = set(raw) - {f.name for f in service.fields}
    if unknown:
        raise ValueError(f"{service.label} does not take {', '.join(sorted(unknown))}.")
    values: dict[str, str] = {}
    for f in service.fields:
        value = raw.get(f.name)
        if value is None or (isinstance(value, str) and not value.strip()):
            if f.required:
                raise ValueError(f"{service.label} needs {f.name}: {f.description}")
            continue
        if not isinstance(value, (str, int)):
            raise ValueError(f"{f.name} must be text.")
        values[f.name] = str(value).strip()[:200]
    if service.kind == "txexplain":
        values["tx_hash"] = normalize_hash(values["tx_hash"])
        chain = normalize_chain(values.get("chain"))
        if chain:
            values["chain"] = chain
        else:
            values.pop("chain", None)
    return values


def manifest(service: Service, settings: Settings) -> dict[str, Any]:
    """Machine-readable description of a service (served at agent-endpoint[web])."""
    return {
        "name": ens_name(service, settings),
        "label": service.label,
        "title": service.title,
        "description": service.description,
        "kind": service.kind,
        "code_sha256": code_sha256(),
        "input": {
            "mode": "demo" if settings.demo_only else ("text" if service.takes_text else "upload"),
            "fields": input_spec(service) if service.takes_text and not settings.demo_only else None,
            "format": "bundled synthetic mzML" if settings.demo_only else service.input_format,
            "min_files": 0 if settings.demo_only else service.min_files,
            "max_files": 0 if settings.demo_only else service.max_files,
            "params": {} if settings.demo_only or service.kind != "gcms" else {
                "noise_threshold_percent": {
                    "type": "number",
                    "default": settings.default_noise_threshold_percent,
                    "description": "Peaks below this % of the max TIC are ignored.",
                }
            },
            "columns": None if service.kind != "doseresponse" else {
                "required": ["dose (or concentration)", "number affected (or mortality %)",
                             "group size"],
                "note": (
                    "One row per dose. Column names are detected in English, Portuguese and "
                    "Spanish; the mapping chosen is returned with the result."
                ),
            },
        },
        "output": "A report (input hashes, code hash, payment, summary) plus the full result JSON.",
        "payment": payment_info(service, settings),
        "endpoints": service_urls(service, settings),
        "mcp_tool": {
            "name": "run_demo" if settings.demo_only else "run_service",
            "arguments": {"service": service.label},
        },
    }


def payment_info(service: Service, settings: Settings) -> dict[str, Any] | None:
    """Payment requirements, or None when the API runs for free."""
    if not settings.payments_enabled:
        return None
    return {
        "protocol": "x402",
        "x402Version": X402_VERSION,
        "price": f"{service.price} {settings.payment_symbol}",
        "amount": service.price,
        # The payee the service will ask for. On ENS this is the name's addr record; a client
        # that has not found the name on ENS yet reads it here and knows it is unverified.
        "pay_to": settings.payee_address,
        "pay_to_ens": ens_name(service, settings),
        "facilitator": settings.facilitator_url,
        "accepts": [accepts(settings, service.price)],
    }


def service_records(service: Service, settings: Settings) -> dict[str, str]:
    """ENS text records for one service subname."""
    urls = service_urls(service, settings)
    files = (
        f"{service.min_files}"
        if service.min_files == service.max_files
        else f"{service.min_files}-{service.max_files}"
    )
    if settings.demo_only:
        input_type, files, run_url = "demo", "0", urls["run"]
        agent_context = (
            f"{service.title}. Run the bundled synthetic GC-MS sample. "
            f"Call the MCP tool run_demo with service=\"{service.label}\", "
            f"or POST to {run_url} with an empty body. "
            "The report includes the input, result and analysis code hashes."
        )
    elif service.takes_text:
        input_type, run_url = service.input_type, urls["run_input"]
        example = json.dumps({"input": {f.name: f.example for f in service.fields if f.example}})
        agent_context = (
            f"{service.title}. {service.description} "
            f"Input: JSON {example} (fields: "
            + "; ".join(f"{f.name}{'' if f.required else ' (optional)'}: {f.description.rstrip('.')}" for f in service.fields)
            + f"). Call the MCP tool run_service with service=\"{service.label}\" and input={{...}}, "
            f"or POST that JSON to {run_url}. "
            "Every run returns a report with input and result hashes."
        )
    else:
        input_type, run_url = service.input_type, urls["run_from_urls"]
        agent_context = (
            f"{service.title}. {service.description} "
            f"Input: {files} {service.input_format} URL(s). "
            f"Call the MCP tool run_service with service=\"{service.label}\", "
            f"or POST JSON {{\"file_urls\": [...]}} to {run_url}. "
            "Every run returns a report with input and result hashes."
        )
    if settings.payments_enabled:
        agent_context += (
            f" Price: {service.price} {settings.payment_symbol} per run, paid with x402 "
            f"(network {settings.payment_network}) to this ENS name's address: call the run URL, "
            "read the PAYMENT-REQUIRED header of the 402 reply, retry with PAYMENT-SIGNATURE."
        )
    compact = {
        "v": 1,
        "input": input_type,
        "files": files,
        "run": run_url,
    }
    if service.takes_text and not settings.demo_only:
        # Field names; "?" marks an optional one.
        compact["fields"] = ",".join(f.name + ("" if f.required else "?") for f in service.fields)
    records = {
        "description": service.description,
        "url": urls["manifest"],
        "agent-context": agent_context,
        "agent-endpoint[mcp]": urls["mcp"],
        "agent-endpoint[web]": urls["manifest"],
        "agent-endpoint[a2a]": urls["a2a_card"],
        f"{RECORD_PREFIX}.service": json.dumps(compact, separators=(",", ":")),
        f"{RECORD_PREFIX}.code": code_sha256(),
        f"{RECORD_PREFIX}.reports": urls["reports"],
    }
    if settings.demo_only:
        records[f"{RECORD_PREFIX}.price"] = ""
        records[f"{RECORD_PREFIX}.payment"] = ""
    elif settings.payments_enabled:
        records[f"{RECORD_PREFIX}.price"] = f"{service.price} {settings.payment_symbol}"
        records[f"{RECORD_PREFIX}.payment"] = json.dumps(
            {
                "protocol": "x402",
                "network": settings.payment_network,
                "chain": settings.chain_id,
                "token": settings.payment_token,
                "symbol": settings.payment_symbol,
                "decimals": settings.payment_decimals,
            },
            separators=(",", ":"),
        )
    return records


def parent_records(settings: Settings) -> dict[str, str]:
    """ENS text records for the parent name. The services list is the directory."""
    return {
        "description": "Services you call by ENS name, one name per service.",
        "url": settings.public_url,
        "agent-endpoint[mcp]": f"{settings.public_url}/mcp",
        f"{RECORD_PREFIX}.services": ",".join(available_services(settings)),
        **(
            {f"{RECORD_PREFIX}.agents": settings.buyer_agent_label}
            if settings.buyer_agent_address
            else {}
        ),
    }


def agent_records(settings: Settings) -> list[dict[str, Any]]:
    """ENS records for the buyer agent: the agent that finds services and pays them."""
    if not settings.buyer_agent_address:
        return []
    name = f"{settings.buyer_agent_label}.{settings.ens_parent_name}"
    records = {
        "description": "Buyer agent. Finds services under this name on ENS and pays them with x402 for its users.",
        "agent-context": (
            f"Buyer agent for {settings.ens_parent_name}. It reads each service's ENS records "
            "(agent-context, price, payment network and token, addr) and pays with x402 only when the "
            "402 request matches them. It pays USDC on "
            f"{settings.payment_network}, at most {settings.buyer_agent_max_per_run} USDC per run. "
            "Its paying account is this name's addr record."
        ),
        f"{RECORD_PREFIX}.role": "buyer",
    }
    if settings.web_url:
        records["url"] = settings.web_url
        records["agent-endpoint[web]"] = settings.web_url
    return [{"name": name, "records": records, "address": settings.buyer_agent_address}]


def ens_records(settings: Settings) -> dict[str, Any]:
    """Everything the publish script writes to ENS."""
    return {
        "chain": settings.ens_chain,
        "parent": {
            "name": settings.ens_parent_name,
            "records": parent_records(settings),
        },
        "services": [
            {
                "name": ens_name(s, settings),
                "records": service_records(s, settings),
                # ENS addr record (ETH coin type): who gets paid for this service.
                "address": settings.payee_address if settings.payments_enabled else None,
            }
            for s in available_services(settings).values()
        ],
        "agents": agent_records(settings),
    }


def validate_file_count(service: Service, count: int) -> None:
    if service.takes_text:
        raise ValueError(
            f"{service.label} takes no files: POST JSON {{\"input\": {{...}}}} to "
            f"/services/{service.label}/run-input (fields: {', '.join(f.name for f in service.fields)})."
        )
    if count < service.min_files or count > service.max_files:
        expected = (
            f"exactly {service.min_files}"
            if service.min_files == service.max_files
            else f"{service.min_files} to {service.max_files}"
        )
        raise ValueError(f"{service.label} needs {expected} {service.file_word}(s), got {count}.")


async def run_service(
    service: Service,
    paths: list[Path],
    display_names: list[str],
    noise_threshold_percent: float,
    settings: Settings,
) -> dict[str, Any]:
    """Run the analysis behind a service and return the full output dict."""
    validate_file_count(service, len(paths))
    if service.kind == "doseresponse":
        output = await asyncio.to_thread(analyze_dose_response_files, paths, display_names)
        if output.get("status") != "success":
            raise RuntimeError(output.get("error") or "Dose-response analysis failed.")
        return output

    output = await asyncio.to_thread(
        analyze_gcms_files, paths, noise_threshold_percent, display_names
    )
    if output.get("status") != "success":
        raise RuntimeError(output.get("error") or "GC-MS analysis failed.")

    results = output["results"]
    if service.identify:
        results["library_matches"] = await identify_peaks(
            results.get("top_spectra_data") or [], settings
        )
        results["spectral_library"] = library_info()
    else:
        results["library_matches"] = []

    # PubChem: records for library matches, exact-mass candidates for unmatched high-res peaks.
    if service.identify and settings.pubchem_lookups:
        await add_pubchem_results(results, paths[0], settings)
    return output


TX_SUMMARY_PROMPT = """You explain blockchain transactions to people who are not developers.

You get the facts of one transaction, already decoded. Write 2 to 4 short sentences of plain
English: what happened, who was involved (use the names given), what moved and what it cost.
Rules:
- Use only the facts given. Never invent amounts, names, purposes or prices.
- If the purpose is not clear from the facts, say what happened, not why.
- No Markdown headings, no bullet lists, no hex unless it is the only name for something."""


async def run_text_service(service: Service, values: dict[str, str], settings: Settings) -> dict[str, Any]:
    """Run a text-input service (no files) and return the full output dict."""
    if service.kind != "txexplain":
        raise RuntimeError(f"{service.label} has no text runner.")
    output = await explain_transaction(settings, values["tx_hash"], values.get("chain"))
    results = output["results"]
    results["ai_summary"] = await _tx_ai_summary(results, settings)
    return output


async def _tx_ai_summary(results: dict[str, Any], settings: Settings) -> dict[str, Any] | None:
    """A short AI summary on top of the explanation; the explanation stands without it."""
    if not settings.tx_ai_summary or "standard" not in settings.ai_providers:
        return None
    facts = {
        "headline": results.get("headline"),
        "explanation": results.get("explanation"),
        "function": (results.get("call") or {}).get("signature"),
    }
    try:
        model, text = await short_ai_summary(
            settings, TX_SUMMARY_PROMPT, "Explain this transaction.\n\n" + json.dumps(facts, indent=2)
        )
    except AIReportError as exc:
        return {"model": settings.ai_model, "text": None,
                "error": f"No AI summary this time ({exc}). The explanation above is complete without it."}
    return {"model": model, "text": text}


def summarize(output: dict[str, Any], top_n: int = 15) -> dict[str, Any]:
    """Small, agent-friendly summary of a full result (no chromatogram arrays)."""
    results = output.get("results", {})
    if results.get("kind") == "tx_explanation":
        return summarize_tx(results)
    if results.get("samples") and "estimate" in (results["samples"][0] or {}):
        return _summarize_dose_response(results)
    matches = {
        m["peak_number"]: m for m in results.get("library_matches") or []
    }
    mass_candidates: dict[Any, list[dict[str, Any]]] = {}
    for entry in results.get("mass_candidates") or []:
        mass_candidates.setdefault(entry.get("peak_number"), []).append(entry)

    samples = [
        {
            "filename": s.get("filename"),
            "total_scans": s.get("total_scans"),
            "rt_range_min": s.get("rt_range_min"),
            "peak_count": len(s.get("quantitative_report") or []),
            "shift_seconds": s.get("shift_seconds"),
        }
        for s in results.get("samples") or []
    ]

    peaks = sorted(
        results.get("quantitative_report") or [],
        key=lambda p: p.get("area_percent") or 0,
        reverse=True,
    )[:top_n]
    top_peaks = []
    for p in peaks:
        row = {
            "peak_number": p.get("peak_number"),
            "rt_minutes": round(float(p.get("rt_minutes") or 0), 3),
            "area_percent": round(float(p.get("area_percent") or 0), 2),
        }
        match = matches.get(p.get("peak_number"))
        if match:
            row["match_name"] = match.get("match_name")
            row["similarity_score"] = match.get("similarity_score")
        pubchem = (match or {}).get("pubchem") or {}
        if pubchem.get("cid"):
            row["pubchem_cid"] = pubchem["cid"]
            row["formula"] = pubchem.get("formula")
        candidates = [
            f"{c.get('name')} ({c.get('formula')}, {entry.get('assumption')}, {c.get('ppm_error')} ppm)"
            for entry in mass_candidates.get(p.get("peak_number"), [])
            for c in entry.get("candidates") or []
        ][:3]
        if not match and candidates:
            # Same exact mass only; not an identification.
            row["exact_mass_candidates_not_identified"] = candidates
        top_peaks.append(row)

    summary: dict[str, Any] = {"samples": samples, "top_peaks": top_peaks}

    comparison = results.get("comparison")
    if comparison:
        tic = comparison.get("tic_metrics") or {}
        matching = comparison.get("peak_matching") or {}
        summary["comparison"] = {
            "verdict": comparison.get("verdict"),
            "tic_pearson_r": tic.get("pearson_r"),
            "tic_cosine_similarity": tic.get("cosine_similarity"),
            "peak_jaccard_overlap": matching.get("jaccard_overlap"),
            "mean_spectral_cosine": matching.get("mean_spectral_cosine"),
            "matched_peak_count": matching.get("matched_count"),
        }
    if results.get("warnings"):
        summary["warnings"] = results["warnings"]
    return summary


def _summarize_dose_response(results: dict[str, Any]) -> dict[str, Any]:
    """Agent-friendly summary of a dose-response run (no curve arrays)."""
    samples = []
    for sample in results.get("samples") or []:
        estimate = sample.get("estimate") or {}
        model = (sample.get("models") or {}).get(sample.get("best_model")) or {}
        samples.append(
            {
                "label": sample.get("label"),
                "filename": sample.get("filename"),
                "unit": sample.get("unit"),
                "model": sample.get("best_model"),
                "ed50": estimate.get("dose"),
                "ci_lower": estimate.get("lower"),
                "ci_upper": estimate.get("upper"),
                "slope": model.get("slope"),
                "goodness_of_fit_p": model.get("goodness_of_fit_p"),
                "heterogeneity_applied": model.get("heterogeneity_applied"),
                "abbott_applied": (sample.get("control") or {}).get("abbott_applied"),
                "dose_count": len(sample.get("observed") or []),
                "column_mapping": sample.get("mapping"),
                "warnings": sample.get("warnings"),
            }
        )
    summary: dict[str, Any] = {"samples": samples, "summary": results.get("summary")}
    if results.get("comparison"):
        summary["comparison"] = results["comparison"]
    return summary
