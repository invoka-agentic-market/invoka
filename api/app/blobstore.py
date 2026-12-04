"""Private Vercel Blob storage for the hosted app (reports, results, payment claims).

On Vercel there is no lasting disk, so the API keeps its records here. Locally the
same records stay in files under api/data (see reports.py and payments.py).
"""

from __future__ import annotations

import json
from typing import Any

from vercel import blob

from app.config import Settings

ROOT = "invoka-data"


def key(settings: Settings, *parts: str) -> str:
    """Blob pathname for a record, separated by deployment environment."""
    return "/".join((ROOT, settings.demo_storage_prefix, *parts))


async def get_bytes(path: str) -> bytes | None:
    try:
        found = await blob.get_blob(path, access="private")
    except blob.BlobNotFoundError:
        return None
    return bytes(found.body)


async def get_json(path: str) -> dict[str, Any] | None:
    body = await get_bytes(path)
    return json.loads(body) if body is not None else None


async def put_bytes(path: str, body: bytes, *, overwrite: bool = True, content_type: str = "application/json") -> bool:
    """Write a blob. With overwrite=False, returns False when it already exists."""
    try:
        await blob.put_blob(path, body, access="private", content_type=content_type, allow_overwrite=overwrite)
    except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
        if overwrite or await get_bytes(path) is None:
            raise
        return False
    return True


async def put_json(path: str, data: Any, *, overwrite: bool = True) -> bool:
    return await put_bytes(path, json.dumps(data, default=str).encode(), overwrite=overwrite)


async def delete(path: str) -> None:
    try:
        await blob.delete_blob(path)
    except blob.BlobNotFoundError:
        pass


async def list_paths(prefix: str, limit: int = 1000) -> list[str]:
    paths: list[str] = []
    async for item in blob.query_blobs(prefix=prefix, page_size=min(limit, 1000)):
        paths.append(item.pathname)
        if len(paths) >= limit:
            break
    return paths
