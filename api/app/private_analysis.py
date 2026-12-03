"""Wallet-owned GC-MS runs on the private Blob store."""

from __future__ import annotations

import asyncio
import base64
import gzip
import json
import shutil
import tempfile
import zlib
from pathlib import Path
from typing import Any, BinaryIO
from xml.etree.ElementTree import ParseError

from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException
from vercel import blob

from app.config import Settings
from app.reports import build_report, file_sha256
from app.services import DEMO_LABEL, SERVICES, code_sha256, ens_name, run_service, summarize

MAX_UPLOAD_BYTES = 24 * 1024 * 1024
MAX_XML_BYTES = 96 * 1024 * 1024
MAX_ARRAY_BYTES = 128 * 1024
MAX_EXPANDED_ARRAY_BYTES = 192 * 1024 * 1024
MAX_SCANS = 60_000
MAX_RESULT_BYTES = 20 * 1024 * 1024


class InvalidSample(ValueError):
    """The uploaded file cannot be processed within the private pilot's limits."""


async def _read_json(path: str) -> dict[str, Any] | None:
    try:
        value = await blob.get_blob(path, access="private")
    except blob.BlobNotFoundError:
        return None
    return json.loads(value.body)


def _copy_bounded(source: BinaryIO, target: BinaryIO) -> None:
    remaining = MAX_XML_BYTES
    while chunk := source.read(65536):
        remaining -= len(chunk)
        if remaining < 0:
            raise InvalidSample("The uncompressed sample exceeds 96 MiB.")
        target.write(chunk)


def _prepare_xml(upload: Path, path: Path, compressed: bool) -> None:
    """Expand and validate the XML and bounded spectral arrays before invoking the analyzer."""
    try:
        opener = gzip.open if compressed else open
        with opener(upload, "rb") as source, path.open("wb") as target:
            if compressed:
                _copy_bounded(source, target)
            else:
                shutil.copyfileobj(source, target)

        stack = []
        scans = 0
        expanded_total = 0
        for event, element in ElementTree.iterparse(path, events=("start", "end"), forbid_dtd=True):
            tag = element.tag.rsplit("}", 1)[-1]
            if event == "start":
                if not stack and tag not in ("mzML", "indexedmzML"):
                    raise InvalidSample("The file does not contain an mzML document.")
                if len(stack) >= 64:
                    raise InvalidSample("The mzML document is nested too deeply.")
                stack.append(element)
                continue
            if tag == "binaryDataArray":
                compression = False
                encoded = ""
                for child in element:
                    name = child.tag.rsplit("}", 1)[-1]
                    if name == "cvParam":
                        accession = child.get("accession")
                        if accession in ("MS:1000574", "MS:1000576"):
                            compression = accession == "MS:1000574"
                    elif name == "binary" and child.text:
                        encoded = child.text.strip()
                if encoded:
                    data = base64.b64decode("".join(encoded.split()), validate=True)
                    if compression:
                        unpacker = zlib.decompressobj()
                        data = unpacker.decompress(data, MAX_ARRAY_BYTES + 1)
                        if not unpacker.eof:
                            raise InvalidSample("A compressed spectrum array is too large or incomplete.")
                    expanded_total += len(data)
                    if len(data) > MAX_ARRAY_BYTES or expanded_total > MAX_EXPANDED_ARRAY_BYTES:
                        raise InvalidSample("The spectrum arrays exceed the supported size.")
            if tag == "spectrum":
                scans += 1
                if scans > MAX_SCANS:
                    raise InvalidSample("The sample exceeds 60,000 spectra.")
            if tag in ("binaryDataArray", "spectrum", "chromatogram") and len(stack) > 1:
                stack[-2].remove(element)
            stack.pop()
        if scans == 0:
            raise InvalidSample("No spectra were found in the mzML file.")
    except (OSError, EOFError, ParseError, DefusedXmlException, zlib.error) as exc:
        raise InvalidSample("The file is not a supported mzML or mzML.gz sample.") from exc
    except ValueError as exc:
        if isinstance(exc, InvalidSample):
            raise
        raise InvalidSample("A spectrum contains invalid binary data.") from exc


async def run_private_sample(settings: Settings, owner: str, job_id: str) -> dict[str, Any] | None:
    prefix = f"invoka-private/{settings.demo_storage_prefix}/{owner}"
    report_path = f"{prefix}/reports/{job_id}.json"
    result_path = f"{prefix}/results/{job_id}.json"
    result_url = f"{settings.public_url}/api/analyses/{job_id}/result"
    report = await _read_json(report_path)
    if report:
        return {**report, "result_url": result_url}
    job = await _read_json(f"{prefix}/jobs/{job_id}.json")
    if job is None:
        return None
    name = job["name"]
    gzip_file = name.lower().endswith(".gz")
    extension = "mzML.gz" if gzip_file else "mzML"
    source_path = f"{prefix}/uploads/{job_id}.{extension}"
    with tempfile.TemporaryDirectory(prefix="invoka-private-") as directory:
        source = Path(directory) / f"upload.{extension}"
        mzml = Path(directory) / "sample.mzML"
        size = 0
        try:
            async with blob.stream_blob(source_path, access="private") as download:
                with source.open("wb") as output:
                    async for chunk in download:
                        size += len(chunk)
                        if size > MAX_UPLOAD_BYTES or size > job["size"]:
                            raise InvalidSample("The uploaded file exceeds its declared size.")
                        output.write(chunk)
        except blob.BlobNotFoundError:
            return None
        if size != job["size"]:
            raise InvalidSample("The uploaded file is incomplete.")
        await asyncio.to_thread(_prepare_xml, source, mzml, gzip_file)
        digest = await asyncio.to_thread(file_sha256, source)
        service = SERVICES[DEMO_LABEL]
        noise = settings.default_noise_threshold_percent
        try:
            result = await run_service(service, [mzml], [name], noise, settings)
            payload = json.dumps(result, separators=(",", ":"), allow_nan=False).encode()
        except (ValueError, RuntimeError) as exc:
            raise InvalidSample("The analyzer could not profile this mzML file.") from exc
    if len(payload) > MAX_RESULT_BYTES:
        raise InvalidSample("This analysis generated more than 20 MiB of results.")
    report = build_report(
        report_id=job_id, settings=settings, service_name=ens_name(service, settings),
        service_label=service.label, code_sha256=code_sha256(),
        inputs=[{"name": name, "sha256": digest, "bytes": size}],
        params={"noise_threshold_percent": noise}, output=result, summary=summarize(result),
    )
    report["result_url"] = result_url
    try:
        await blob.put_blob(result_path, payload, access="private", content_type="application/json")
    except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
        # A previous attempt may have saved the result before saving the report.
        existing = await blob.get_blob(result_path, access="private")
        if existing.body != payload:
            raise
    try:
        await blob.put_blob(
            report_path, json.dumps(report).encode(), access="private", content_type="application/json",
        )
    except (blob.BlobPreconditionFailedError, blob.BlobUnknownError):
        if stored := await _read_json(report_path):
            return {**stored, "result_url": result_url}
        raise
    return report
