"""Build the local GC-MS (electron ionization) spectral library used by gcms-identify.

Input: MoNA's "GC-MS Spectra" JSON export (the .zip or the .json inside it), from
https://mona.fiehnlab.ucdavis.edu/downloads. Do not commit the download.

Output (committed): app/spectral_library/gcms_ei_library.npz and a JSON sidecar with the
source, licenses, date, record count and the npz's sha256.

    cd api
    curl -L -o /tmp/mona-gcms.zip \
      https://mona.fiehnlab.ucdavis.edu/rest/downloads/retrieve/5c04e711-9b3f-4d1d-84f6-8c3803924252
    .venv/bin/python scripts/build_library.py /tmp/mona-gcms.zip --downloaded 2026-12-04

What is kept: electron-ionization (EI) spectra only. Chemical ionization, APCI, field
ionization, MS/MS, negative-mode and in-silico (predicted) records are left out. Each
spectrum is binned to nominal mass (m/z rounded to the nearest integer, intensities in the
same bin summed), scaled to a base peak of 999, cut to m/z <= 700 and to its strongest
peaks. Exact duplicates (same compound, same peak list) are kept once.
"""

from __future__ import annotations

import argparse
import collections
import datetime as dt
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path
from typing import Any

import numpy as np

OUT_DIR = Path(__file__).resolve().parents[1] / "app" / "spectral_library"
OUT_NAME = "gcms_ei_library"
SOURCE_URL = "https://mona.fiehnlab.ucdavis.edu/downloads"
EXPORT_URL = "https://mona.fiehnlab.ucdavis.edu/rest/downloads/retrieve/5c04e711-9b3f-4d1d-84f6-8c3803924252"
ATTRIBUTION = (
    "MassBank of North America (MoNA), Fiehn Lab, UC Davis, https://mona.fiehnlab.ucdavis.edu. "
    "Spectra contributed by MassBank (Europe/Japan), HMDB, FiehnLib, NIST plant metabolites "
    "and other contributors; see each record's library_id."
)
# Records that state no license fall under MoNA's default terms (CC BY 4.0). HMDB-sourced
# records also carry HMDB's own terms (free to use; commercial use needs HMDB's permission).
DEFAULT_LICENSE = "CC BY 4.0 (MoNA default)"
HMDB_LICENSE = "HMDB terms (non-commercial; cite HMDB)"

MAX_MZ = 700
MAX_PEAKS = 50
MIN_PEAKS = 3
_NOT_EI = re.compile(r"(^|[^A-Z])(A?P?CI|FI|ESI|FAB|MALDI)([^A-Z]|$)")
_EI = re.compile(r"(^|[^A-Z])EI([^A-Z]|$)|ELECTRON IMPACT|ELECTRON IONI")


def _load(path: Path) -> list[dict[str, Any]]:
    if path.suffix == ".zip":
        with zipfile.ZipFile(path) as zf:
            name = next(n for n in zf.namelist() if n.endswith(".json"))
            with zf.open(name) as fh:
                return json.load(fh)
    with path.open("rb") as fh:
        return json.load(fh)


def _meta(items: list[dict[str, Any]] | None) -> dict[str, str]:
    out: dict[str, str] = {}
    for m in items or []:
        name = str(m.get("name") or "").strip().lower()
        if name and name not in out and m.get("value") not in (None, ""):
            out[name] = str(m["value"]).strip()
    return out


def _skip_reason(rec: dict[str, Any], md: dict[str, str]) -> str | None:
    tags = {str(t.get("text") or "") for t in rec.get("tags") or []}
    if "In-Silico" in tags or "predicted" in (md.get("comments") or "").lower():
        return "in-silico"
    level = (md.get("ms level") or "MS1").upper()
    if level not in ("MS1", "MS"):
        return "ms/ms"
    if (md.get("ionization mode") or "positive").lower().startswith("neg"):
        return "negative mode"
    if md.get("reagent gas"):
        return "chemical ionization"
    for key in ("instrument type", "ionization"):
        value = (md.get(key) or "").upper()
        if _NOT_EI.search(value) and not _EI.search(value):
            return "not EI"
    return None


def _peaks(raw: str) -> tuple[np.ndarray, np.ndarray] | None:
    mzs, ints = [], []
    for token in (raw or "").split():
        if ":" not in token:
            continue
        a, b = token.split(":", 1)
        try:
            mz, it = float(a), float(b)
        except ValueError:
            continue
        if np.isfinite(mz) and np.isfinite(it) and it > 0 and 0.5 <= mz:
            mzs.append(mz)
            ints.append(it)
    if not mzs:
        return None
    bins = np.rint(np.asarray(mzs)).astype(np.int64)
    summed = np.bincount(bins, weights=np.asarray(ints))
    nominal = np.flatnonzero(summed > 0)
    nominal = nominal[nominal <= MAX_MZ]
    if nominal.size == 0:
        return None
    values = summed[nominal]
    values = values / values.max() * 999.0
    order = np.argsort(-values, kind="stable")[:MAX_PEAKS]
    nominal, values = nominal[order], values[order]
    keep = values >= 0.5
    nominal, values = nominal[keep], np.rint(values[keep])
    order = np.argsort(nominal)
    return nominal[order].astype(np.uint16), values[order].astype(np.uint16)


def _float(value: str | None) -> float:
    try:
        return float(value) if value else float("nan")
    except ValueError:
        return float("nan")


def _record(rec: dict[str, Any]) -> dict[str, Any] | None:
    md = _meta(rec.get("metaData"))
    compound = (rec.get("compound") or [{}])[0]
    cmd = _meta(compound.get("metaData"))
    names = [str(n.get("name") or "").strip() for n in compound.get("names") or []]
    names = [n for n in names if n and not n.startswith("#")]
    name = names[0] if names else ""
    if not name:
        return None
    deriv = (md.get("derivatization type") or "").strip()
    if deriv and deriv.lower() not in ("no", "none", "0", "underivatized") and deriv.lower() not in name.lower():
        name = f"{name} ({deriv})"
    library = (rec.get("library") or {}).get("library") or "MoNA"
    license_ = md.get("license") or (HMDB_LICENSE if library == "HMDB" else DEFAULT_LICENSE)
    inchikey = (compound.get("inchiKey") or cmd.get("inchikey") or "").strip().upper()
    if not re.fullmatch(r"[A-Z]{14}-[A-Z]{10}-[A-Z]", inchikey):
        inchikey = ""
    return {
        "id": str(rec.get("id") or ""),
        "name": re.sub(r"\s+", " ", name)[:200],
        "inchikey": inchikey,
        "formula": (cmd.get("molecular formula") or md.get("molecular formula") or "").replace(" ", ""),
        "exact_mass": _float(cmd.get("total exact mass") or md.get("exact mass")),
        "library": library,
        "license": license_,
        "_md": md,
    }


def _strings(values: list[str]) -> tuple[np.ndarray, np.ndarray]:
    """Strings as one UTF-8 byte blob plus offsets (no pickled object arrays in the npz)."""
    encoded = [v.encode("utf-8") for v in values]
    offsets = np.zeros(len(encoded) + 1, dtype=np.int64)
    offsets[1:] = np.cumsum([len(b) for b in encoded])
    return np.frombuffer(b"".join(encoded), dtype=np.uint8).copy(), offsets


def _write_npz(path: Path, arrays: dict[str, np.ndarray]) -> None:
    """np.savez_compressed with a fixed timestamp, so the same input gives the same bytes."""
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for key in sorted(arrays):
            buf = io.BytesIO()
            np.lib.format.write_array(buf, np.ascontiguousarray(arrays[key]), allow_pickle=False)
            info = zipfile.ZipInfo(f"{key}.npy", date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, buf.getvalue(), compresslevel=9)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("export", type=Path, help="MoNA GC-MS JSON export (.zip or .json)")
    parser.add_argument("--downloaded", default=dt.date.today().isoformat(), help="download date (YYYY-MM-DD)")
    parser.add_argument("--exclude-license", action="append", default=[],
                        help="drop records with this license (repeatable), e.g. 'CC BY-NC-SA'")
    parser.add_argument("--out-dir", type=Path, default=OUT_DIR)
    args = parser.parse_args(argv)

    export_sha = hashlib.sha256(args.export.read_bytes()).hexdigest()
    records = _load(args.export)
    total = len(records)
    skipped: collections.Counter[str] = collections.Counter()
    seen: set[tuple[str, bytes]] = set()
    rows: list[dict[str, Any]] = []
    for rec in records:
        md = _meta(rec.get("metaData"))
        reason = _skip_reason(rec, md)
        if reason:
            skipped[reason] += 1
            continue
        row = _record(rec)
        if row is None:
            skipped["no compound name"] += 1
            continue
        if row["license"] in args.exclude_license:
            skipped[f"license {row['license']}"] += 1
            continue
        peaks = _peaks(rec.get("spectrum") or "")
        if peaks is None or peaks[0].size < MIN_PEAKS:
            skipped[f"fewer than {MIN_PEAKS} peaks"] += 1
            continue
        key = (row["inchikey"] or row["name"].lower(), peaks[0].tobytes() + peaks[1].tobytes())
        if key in seen:
            skipped["exact duplicate"] += 1
            continue
        seen.add(key)
        row["mz"], row["intensity"] = peaks
        rows.append(row)
    del records

    counts = np.array([r["mz"].size for r in rows], dtype=np.int64)
    offsets = np.zeros(len(rows) + 1, dtype=np.int64)
    offsets[1:] = np.cumsum(counts)
    libraries = sorted({r["library"] for r in rows})
    licenses = sorted({r["license"] for r in rows})
    arrays: dict[str, np.ndarray] = {
        "peak_offsets": offsets,
        "peak_mz": np.concatenate([r["mz"] for r in rows]),
        "peak_intensity": np.concatenate([r["intensity"] for r in rows]),
        "exact_mass": np.array([r["exact_mass"] for r in rows], dtype=np.float64),
        "library_index": np.array([libraries.index(r["library"]) for r in rows], dtype=np.uint8),
        "license_index": np.array([licenses.index(r["license"]) for r in rows], dtype=np.uint8),
    }
    for field in ("id", "name", "inchikey", "formula"):
        blob, offs = _strings([r[field] for r in rows])
        arrays[f"{field}_utf8"], arrays[f"{field}_offsets"] = blob, offs
    blob, offs = _strings(libraries)
    arrays["libraries_utf8"], arrays["libraries_offsets"] = blob, offs
    blob, offs = _strings(licenses)
    arrays["licenses_utf8"], arrays["licenses_offsets"] = blob, offs

    args.out_dir.mkdir(parents=True, exist_ok=True)
    npz = args.out_dir / f"{OUT_NAME}.npz"
    _write_npz(npz, arrays)
    sha = hashlib.sha256(npz.read_bytes()).hexdigest()
    sidecar = {
        "name": "MoNA GC-MS spectra, electron ionization, nominal mass",
        "source": "MassBank of North America (MoNA) GC-MS Spectra export (JSON)",
        "source_url": SOURCE_URL,
        "export_url": EXPORT_URL,
        "export_sha256": export_sha,
        "downloaded": args.downloaded,
        "attribution": ATTRIBUTION,
        "license": (
            "Mixed, per record (see licenses). MassBank records carry their own CC license; "
            "records without one fall under MoNA's CC BY 4.0. Derived spectra keep each "
            "record's license and attribution."
        ),
        "licenses": dict(collections.Counter(r["license"] for r in rows).most_common()),
        "libraries": dict(collections.Counter(r["library"] for r in rows).most_common()),
        "excluded_licenses": args.exclude_license,
        "export_records": total,
        "records": len(rows),
        "records_with_inchikey": sum(1 for r in rows if r["inchikey"]),
        "distinct_inchikeys": len({r["inchikey"] for r in rows if r["inchikey"]}),
        "skipped": dict(skipped.most_common()),
        "processing": {
            "binning": "nominal mass (m/z rounded to nearest integer, intensities summed)",
            "max_mz": MAX_MZ,
            "max_peaks_per_spectrum": MAX_PEAKS,
            "min_peaks_per_spectrum": MIN_PEAKS,
            "intensity_scale": "base peak = 999, integers",
        },
        "file": npz.name,
        "file_bytes": npz.stat().st_size,
        "sha256": sha,
    }
    (args.out_dir / f"{OUT_NAME}.json").write_text(json.dumps(sidecar, indent=2) + "\n")
    print(json.dumps({k: sidecar[k] for k in ("records", "file_bytes", "sha256", "skipped", "licenses", "libraries")}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
