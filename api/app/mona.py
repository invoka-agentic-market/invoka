"""Asynchronous MassBank of North America (MoNA) similarity search client."""

from __future__ import annotations

import asyncio
import logging
from typing import Any

import httpx

from app.config import Settings

logger = logging.getLogger(__name__)


def _parse_library_spectrum(raw_spectrum: str | None) -> list[dict[str, float]]:
    if not raw_spectrum:
        return []
    points: list[dict[str, float]] = []
    for token in raw_spectrum.split():
        if ":" not in token:
            continue
        mz_str, int_str = token.split(":", 1)
        try:
            points.append({"mz": float(mz_str), "intensity": float(int_str)})
        except ValueError:
            continue
    return points


def _extract_compound_name(hit: dict[str, Any]) -> str:
    compounds = hit.get("compound") or []
    if not compounds:
        return "Unknown"
    names = compounds[0].get("names") or []
    if not names:
        return "Unknown"
    return str(names[0].get("name") or "Unknown")


async def identify_single_peak(
    client: httpx.AsyncClient,
    peak_data: dict[str, Any],
    settings: Settings,
) -> dict[str, Any] | None:
    """Query MoNA similarity search for a single peak spectrum."""
    spectrum_points = peak_data.get("spectrum_data") or []
    if not spectrum_points:
        return None

    spectrum_string = " ".join(
        f"{p['mz']:.4f}:{(p.get('relative_intensity') or 0.0):.0f}"
        for p in spectrum_points
    )
    payload = {
        "spectrum": spectrum_string,
        "minSimilarity": settings.mona_min_similarity,
        "algorithm": "default",
    }

    try:
        response = await client.post(
            settings.mona_api_url,
            json=payload,
            headers={
                "Content-Type": "application/json",
                "User-Agent": "MassSpecWorker/1.0",
            },
            timeout=settings.mona_timeout_seconds,
        )
        if not response.is_success:
            return None

        api_results = response.json()
        if not api_results:
            return None

        best_hit = api_results[0]
        hit_obj = best_hit.get("hit") or {}
        return {
            "peak_number": peak_data["peak_number"],
            "match_name": _extract_compound_name(hit_obj),
            "similarity_score": best_hit.get("score"),
            "library_spectrum": _parse_library_spectrum(hit_obj.get("spectrum")),
        }
    except Exception as exc:
        logger.warning(
            "Peak #%s MoNA lookup failed/timed out: %s",
            peak_data.get("peak_number"),
            exc,
        )
        return None


async def identify_top_peaks(
    spectra_data: list[dict[str, Any]],
    settings: Settings,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Identify up to settings.mona_max_peaks spectra with bounded concurrency."""
    top_spectra = spectra_data[: settings.mona_max_peaks]
    if not top_spectra:
        return []

    semaphore = asyncio.Semaphore(max(1, settings.mona_concurrency))

    async def _bounded_lookup(
        http_client: httpx.AsyncClient, spec: dict[str, Any]
    ) -> dict[str, Any] | None:
        async with semaphore:
            return await identify_single_peak(http_client, spec, settings)

    if client is not None:
        raw_matches = await asyncio.gather(
            *(_bounded_lookup(client, spec) for spec in top_spectra)
        )
    else:
        async with httpx.AsyncClient() as owned_client:
            raw_matches = await asyncio.gather(
                *(_bounded_lookup(owned_client, spec) for spec in top_spectra)
            )

    return [match for match in raw_matches if match is not None]
