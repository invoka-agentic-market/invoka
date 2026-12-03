"""Download input files given by URL (used by agents that cannot upload files)."""

from __future__ import annotations

from pathlib import Path
from urllib.parse import urlparse

import httpx


async def download_file(
    client: httpx.AsyncClient, file_url: str, output_path: Path, max_bytes: int
) -> None:
    """Stream a remote http(s) file to local disk, refusing files above max_bytes."""
    if urlparse(file_url).scheme not in ("http", "https"):
        raise ValueError(f"Only http(s) URLs are supported: {file_url}")
    async with client.stream("GET", file_url, follow_redirects=True, timeout=120.0) as resp:
        if not resp.is_success:
            raise RuntimeError(
                f"Failed to download {file_url}: {resp.status_code} {resp.reason_phrase}"
            )
        written = 0
        with open(output_path, "wb") as fh:
            async for chunk in resp.aiter_bytes(chunk_size=65536):
                written += len(chunk)
                if written > max_bytes:
                    raise ValueError(
                        f"File at {file_url} is larger than {max_bytes // (1024 * 1024)} MB."
                    )
                fh.write(chunk)
