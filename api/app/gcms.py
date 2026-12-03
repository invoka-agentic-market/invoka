"""Pure-Python GC-MS mzML reader, chromatogram processor, and peak integrator.

Produces the same JSON schema as the earlier R/xcms pipeline without
requiring R, Bioconductor, or C++ mass-spec libraries.
"""

from __future__ import annotations

import base64
import gzip
import logging
import xml.etree.ElementTree as ET
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO

import numpy as np

from app.comparison import compute_sample_comparison

logger = logging.getLogger(__name__)

# HUPO PSI-MS CV accessions used in mzML binaryDataArray and scan elements
_CV_SCAN_START_TIME = "MS:1000016"
_CV_TOTAL_ION_CURRENT = "MS:1000285"
_CV_MZ_ARRAY = "MS:1000514"
_CV_INTENSITY_ARRAY = "MS:1000515"
_CV_32_INT = "MS:1000519"
_CV_32_FLOAT = "MS:1000521"
_CV_64_INT = "MS:1000522"
_CV_64_FLOAT = "MS:1000523"
_CV_ZLIB = "MS:1000574"
_CV_NO_COMPRESSION = "MS:1000576"
_CV_NUMPRESS_ACCESSIONS = {
    "MS:1002312",
    "MS:1002313",
    "MS:1002314",
    "MS:1002746",
    "MS:1002747",
    "MS:1002748",
}

# Unit Ontology accessions for retention time
_UO_SECOND = "UO:0000010"
_UO_MILLISECOND = "UO:0000028"
_UO_MINUTE = "UO:0000031"

_DTYPE_MAP: dict[str, np.dtype[Any]] = {
    _CV_32_FLOAT: np.dtype("<f4"),
    _CV_64_FLOAT: np.dtype("<f8"),
    _CV_32_INT: np.dtype("<i4"),
    _CV_64_INT: np.dtype("<i8"),
}


@dataclass
class Peak:
    peak_number: int
    rt_apex: float
    rt_start: float
    rt_end: float
    peak_height: float
    peak_area: float


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _open_mzml(file_path: Path) -> BinaryIO:
    with open(file_path, "rb") as probe:
        magic = probe.read(2)
    if magic == b"\x1f\x8b" or file_path.suffix.lower() == ".gz":
        return gzip.open(file_path, "rb")
    return open(file_path, "rb")


def _decode_binary_array(elem: ET.Element) -> tuple[str | None, np.ndarray]:
    """Decode a <binaryDataArray> element into ('mz'|'intensity'|None, float64 ndarray)."""
    array_kind: str | None = None
    dtype: np.dtype[Any] = np.dtype("<f8")
    compressed = False
    binary_text = ""

    for child in elem:
        name = _local_name(child.tag)
        if name == "cvParam":
            acc = child.attrib.get("accession", "")
            if acc == _CV_MZ_ARRAY:
                array_kind = "mz"
            elif acc == _CV_INTENSITY_ARRAY:
                array_kind = "intensity"
            elif acc in _DTYPE_MAP:
                dtype = _DTYPE_MAP[acc]
            elif acc == _CV_ZLIB:
                compressed = True
            elif acc == _CV_NO_COMPRESSION:
                compressed = False
            elif acc in _CV_NUMPRESS_ACCESSIONS:
                raise ValueError(
                    f"Unsupported MS-Numpress compression ({acc}). "
                    "Convert mzML using standard zlib or uncompressed encoding."
                )
        elif name == "binary" and child.text:
            binary_text = child.text.strip()

    if not binary_text:
        return array_kind, np.empty(0, dtype=np.float64)

    raw_bytes = base64.b64decode(binary_text)
    if compressed:
        raw_bytes = zlib.decompress(raw_bytes)

    arr = np.frombuffer(raw_bytes, dtype=dtype).astype(np.float64, copy=False)
    return array_kind, arr


def _extract_scan_rt_and_tic(spectrum_elem: ET.Element) -> tuple[float, float | None]:
    """Extract retention time (seconds) and optional TIC from a <spectrum> element."""
    rt_seconds: float | None = None
    tic_value: float | None = None

    for elem in spectrum_elem.iter():
        if _local_name(elem.tag) != "cvParam":
            continue
        acc = elem.attrib.get("accession", "")
        if acc == _CV_SCAN_START_TIME and rt_seconds is None:
            raw_val = float(elem.attrib["value"])
            unit_acc = elem.attrib.get("unitAccession", _UO_SECOND)
            unit_name = elem.attrib.get("unitName", "").lower()
            if unit_acc == _UO_MINUTE or "minute" in unit_name:
                rt_seconds = raw_val * 60.0
            elif unit_acc == _UO_MILLISECOND or "millisecond" in unit_name:
                rt_seconds = raw_val * 0.001
            else:
                rt_seconds = raw_val
        elif acc == _CV_TOTAL_ION_CURRENT and tic_value is None:
            tic_value = float(elem.attrib["value"])

    return (0.0 if rt_seconds is None else rt_seconds), tic_value


def _extract_scan_arrays(spectrum_elem: ET.Element) -> tuple[np.ndarray, np.ndarray]:
    """Extract (mz, intensity) arrays from a <spectrum> element."""
    mz_arr = np.empty(0, dtype=np.float64)
    int_arr = np.empty(0, dtype=np.float64)

    for child in spectrum_elem:
        if _local_name(child.tag) == "binaryDataArrayList":
            for bda in child:
                if _local_name(bda.tag) != "binaryDataArray":
                    continue
                kind, arr = _decode_binary_array(bda)
                if kind == "mz":
                    mz_arr = arr
                elif kind == "intensity":
                    int_arr = arr
            break

    return mz_arr, int_arr


def read_mzml_tic_and_tis(
    file_path: Path, *, collect_tis: bool = False, max_mz_bin: int = 2000
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Stream an mzML file and return (rt_seconds, tic_intensities, 1-Da TIS array)."""
    rt_list: list[float] = []
    tic_list: list[float] = []
    tis_bins = np.zeros(max_mz_bin + 1, dtype=np.float64) if collect_tis else np.empty(0, dtype=np.float64)

    with _open_mzml(file_path) as fh:
        for _, elem in ET.iterparse(fh, events=("end",)):
            if _local_name(elem.tag) != "spectrum":
                continue

            rt_sec, header_tic = _extract_scan_rt_and_tic(elem)
            if collect_tis or header_tic is None:
                mz_arr, int_arr = _extract_scan_arrays(elem)
                scan_tic = (
                    header_tic
                    if header_tic is not None
                    else (float(np.sum(int_arr)) if int_arr.size > 0 else 0.0)
                )
                if collect_tis and mz_arr.size > 0 and int_arr.size > 0:
                    bins = np.rint(mz_arr).astype(np.int64)
                    valid = (bins >= 0) & (bins <= max_mz_bin) & np.isfinite(int_arr) & (int_arr > 0)
                    if np.any(valid):
                        np.add.at(tis_bins, bins[valid], int_arr[valid])
            else:
                scan_tic = header_tic

            rt_list.append(rt_sec)
            tic_list.append(scan_tic)
            elem.clear()

    if not rt_list:
        raise ValueError(f"No spectra found in mzML file: {file_path.name}")

    rt = np.asarray(rt_list, dtype=np.float64)
    tic = np.asarray(tic_list, dtype=np.float64)

    # Ensure scans are ordered by retention time
    if rt.size > 1 and np.any(np.diff(rt) < 0):
        order = np.argsort(rt, kind="mergesort")
        rt = rt[order]
        tic = tic[order]

    return rt, tic, tis_bins


def read_mzml_tic(file_path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Stream an mzML file and return (rt_seconds, tic_intensities) arrays."""
    rt, tic, _ = read_mzml_tic_and_tis(file_path, collect_tis=False)
    return rt, tic


def read_mzml_scans_by_index(
    file_path: Path, target_indices: set[int]
) -> dict[int, tuple[np.ndarray, np.ndarray]]:
    """Stream an mzML file and decode (mz, intensity) only for requested 0-based scan indices."""
    if not target_indices:
        return {}

    extracted: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    max_target = max(target_indices)
    scan_idx = 0

    with _open_mzml(file_path) as fh:
        for _, elem in ET.iterparse(fh, events=("end",)):
            if _local_name(elem.tag) != "spectrum":
                continue

            if scan_idx in target_indices:
                extracted[scan_idx] = _extract_scan_arrays(elem)
                if len(extracted) == len(target_indices):
                    elem.clear()
                    break

            elem.clear()
            scan_idx += 1
            if scan_idx > max_target:
                break

    return extracted


def savitzky_golay(
    y: np.ndarray, half_window: int = 5, poly_order: int = 3
) -> np.ndarray:
    """Apply Savitzky-Golay smoothing equivalent to MsCoreUtils::coefSG(hws=5, k=3)."""
    n = y.size
    if n < 3:
        return y.copy()

    # Shrink window if signal is shorter than requested window
    hws = min(half_window, (n - 1) // 2)
    while hws > 0 and (2 * hws + 1) <= poly_order:
        hws -= 1
    if hws < 1:
        return y.copy()

    order = min(poly_order, 2 * hws)
    x = np.arange(-hws, hws + 1, dtype=np.float64)
    vandermonde = np.vander(x, N=order + 1, increasing=True)
    coeffs = np.linalg.pinv(vandermonde)[0]

    # Edge-replicate padding matches typical boundary behavior without shrinking output length
    padded = np.pad(y, pad_width=hws, mode="edge")
    return np.convolve(padded, coeffs[::-1], mode="valid")


def downsample_chrom(
    rt_seconds: np.ndarray, intensity: np.ndarray, n_out: int = 2000
) -> list[dict[str, float]]:
    """Downsample chromatogram to <= n_out points preserving peak maxima per bin."""
    n = rt_seconds.size
    if n <= n_out:
        return [
            {"rt_min": float(r / 60.0), "intensity": float(val)}
            for r, val in zip(rt_seconds, intensity)
        ]

    # Match R's floor(seq(1, length(rt), length.out = n_out + 1)) in 0-based indexing
    idx = np.floor(np.linspace(0, n - 1, n_out + 1)).astype(int)
    result: list[dict[str, float]] = []

    for i in range(n_out):
        s = int(idx[i])
        e = int(idx[i + 1])
        if s < e:
            seg = intensity[s : e + 1]
            finite_seg = seg[np.isfinite(seg)]
            val = float(np.max(finite_seg)) if finite_seg.size > 0 else 0.0
            result.append({"rt_min": float(rt_seconds[s] / 60.0), "intensity": val})
        else:
            result.append({"rt_min": 0.0, "intensity": 0.0})

    return result


def estimate_shift_seconds(
    ref_rt: np.ndarray,
    ref_int: np.ndarray,
    target_rt: np.ndarray,
    target_int: np.ndarray,
    bin_sec: float = 0.5,
    max_lag_steps: int = 200,
) -> float:
    """Estimate constant RT shift (seconds) to align target chromatogram onto ref using CCF."""
    rt_min = float(np.min(ref_rt))
    rt_max = float(np.max(ref_rt))
    if rt_max <= rt_min:
        return 0.0

    common_time = np.arange(rt_min, rt_max + 1e-12, bin_sec)
    if common_time.size < 2:
        return 0.0

    y1 = np.interp(common_time, ref_rt, ref_int)
    y2 = np.interp(common_time, target_rt, target_int)

    y1c = y1 - np.mean(y1)
    y2c = y2 - np.mean(y2)
    denom = float(np.sqrt(np.sum(y1c * y1c) * np.sum(y2c * y2c)))
    if denom == 0.0:
        return 0.0

    # np.correlate(a, v, 'full')[N - 1 + k] == sum_t a[t + k] * v[t], matching R's ccf(y1, y2)
    corr_full = np.correlate(y1c, y2c, mode="full") / denom
    center = common_time.size - 1
    lag_limit = min(max_lag_steps, common_time.size - 1)
    window = corr_full[center - lag_limit : center + lag_limit + 1]
    best_lag = int(np.argmax(window)) - lag_limit
    return float(best_lag * bin_sec)


def detect_and_integrate_peaks(
    rt_seconds: np.ndarray,
    intensity: np.ndarray,
    noise_thresh: float,
) -> list[Peak]:
    """Detect local maxima above noise_thresh, walk to valleys, and integrate area."""
    n = rt_seconds.size
    if n < 3:
        return []

    diff_sign = np.sign(np.diff(intensity))
    apex_candidates = np.where(np.diff(diff_sign) == -2)[0] + 1
    apexes = apex_candidates[intensity[apex_candidates] > noise_thresh]
    if apexes.size == 0:
        return []

    peaks: list[Peak] = []
    seen_bounds: set[tuple[float, float]] = set()

    for apex_idx in apexes:
        left_idx = int(apex_idx)
        while left_idx > 0 and intensity[left_idx - 1] <= intensity[left_idx]:
            left_idx -= 1

        right_idx = int(apex_idx)
        while right_idx < n - 1 and intensity[right_idx + 1] <= intensity[right_idx]:
            right_idx += 1

        if left_idx >= right_idx or (right_idx - left_idx + 1) < 2:
            continue

        rt_start = float(rt_seconds[left_idx])
        rt_end = float(rt_seconds[right_idx])
        bounds_key = (rt_start, rt_end)
        if bounds_key in seen_bounds:
            continue
        seen_bounds.add(bounds_key)

        peak_rt = rt_seconds[left_idx : right_idx + 1]
        peak_int = intensity[left_idx : right_idx + 1]
        peak_area = float(np.sum(np.diff(peak_rt) * (peak_int[:-1] + peak_int[1:]) * 0.5))

        peaks.append(
            Peak(
                peak_number=0,
                rt_apex=float(rt_seconds[apex_idx]),
                rt_start=rt_start,
                rt_end=rt_end,
                peak_height=float(intensity[apex_idx]),
                peak_area=peak_area,
            )
        )

    peaks.sort(key=lambda p: p.rt_apex)
    for idx, peak in enumerate(peaks, start=1):
        peak.peak_number = idx

    return peaks


def _build_sample_analysis(
    fpath: Path,
    fname: str,
    raw_rt: np.ndarray,
    raw_int: np.ndarray,
    smooth_int: np.ndarray,
    shift_sec: float,
    noise_threshold_percent: float,
) -> dict[str, Any]:
    """Compute chromatograms, peaks, and top-50 spectra for a single mzML file."""
    aligned_rt = raw_rt + shift_sec
    raw_chrom = downsample_chrom(raw_rt, raw_int, n_out=2000)
    smoothed_chrom = downsample_chrom(raw_rt, smooth_int, n_out=2000)
    aligned_chrom = (
        smoothed_chrom
        if shift_sec == 0.0
        else downsample_chrom(aligned_rt, smooth_int, n_out=2000)
    )

    max_val = float(np.nanmax(smooth_int)) if smooth_int.size > 0 else 0.0
    abs_noise = max_val * (noise_threshold_percent / 100.0)
    peaks = detect_and_integrate_peaks(raw_rt, smooth_int, abs_noise)

    quantitative_report: list[dict[str, Any]] = []
    integrated_peaks_details: list[dict[str, Any]] = []
    top_spectra_data: list[dict[str, Any]] = []
    total_area = sum(p.peak_area for p in peaks)

    if peaks:
        quantitative_report = [
            {
                "peak_number": p.peak_number,
                "rt_minutes": round(p.rt_apex / 60.0, 3),
                "peak_area": round(p.peak_area, 0),
                "area_percent": round(
                    (p.peak_area / total_area) * 100.0 if total_area > 0 else 0.0,
                    2,
                ),
            }
            for p in peaks
        ]
        integrated_peaks_details = [
            {
                "rt_apex": p.rt_apex,
                "rt_start": p.rt_start,
                "rt_end": p.rt_end,
                "peak_height": p.peak_height,
                "peak_area": p.peak_area,
                "peak_number": p.peak_number,
                "rt_apex_min": p.rt_apex / 60.0,
                "rt_start_min": p.rt_start / 60.0,
                "rt_end_min": p.rt_end / 60.0,
            }
            for p in peaks
        ]

        top_50 = sorted(peaks, key=lambda p: p.peak_height, reverse=True)[:50]
        peak_to_scan = {
            p.peak_number: int(np.argmin(np.abs(raw_rt - p.rt_apex)))
            for p in top_50
        }
        scans = read_mzml_scans_by_index(fpath, set(peak_to_scan.values()))

        for p in top_50:
            scan_idx = peak_to_scan[p.peak_number]
            mz_arr, int_arr = scans.get(
                scan_idx,
                (np.empty(0, dtype=np.float64), np.empty(0, dtype=np.float64)),
            )
            spectrum_points: list[dict[str, float]] = []
            if mz_arr.size > 0 and int_arr.size > 0:
                max_i = float(np.max(int_arr))
                if max_i > 0.0:
                    mask = int_arr > (max_i * 0.01)
                    spectrum_points = [
                        {
                            "mz": float(mz_val),
                            "relative_intensity": float((iv / max_i) * 100.0),
                        }
                        for mz_val, iv in zip(mz_arr[mask], int_arr[mask])
                    ]
            top_spectra_data.append(
                {
                    "peak_number": p.peak_number,
                    "rt_minutes": round(p.rt_apex / 60.0, 3),
                    "aligned_rt_minutes": round((p.rt_apex + shift_sec) / 60.0, 3),
                    "peak_height": round(p.peak_height, 2),
                    "area_percent": round(
                        (p.peak_area / total_area) * 100.0 if total_area > 0 else 0.0,
                        2,
                    ),
                    "spectrum_data": spectrum_points,
                }
            )

    return {
        "filename": fname,
        "shift_seconds": shift_sec,
        "total_scans": int(raw_rt.size),
        "rt_range_min": [
            round(float(np.min(raw_rt) / 60.0), 3),
            round(float(np.max(raw_rt) / 60.0), 3),
        ],
        "tic_max": round(max_val, 2),
        "total_peak_area": round(total_area, 0),
        "raw_chromatogram_data": raw_chrom,
        "smoothed_chromatogram_data": smoothed_chrom,
        "aligned_chromatogram_data": aligned_chrom,
        "quantitative_report": quantitative_report,
        "integrated_peaks_details": integrated_peaks_details,
        "top_spectra_data": top_spectra_data,
    }


def analyze_gcms_files(
    file_paths: list[Path],
    noise_threshold_percent: float = 2.5,
    display_names: list[str] | None = None,
) -> dict[str, Any]:
    """Run full GC-MS TIC extraction, smoothing, alignment, peak detection, and spectra extraction."""
    if not file_paths:
        return {"status": "error", "error": "No input mzML files provided.", "results": {}}

    chrom_before_list: list[dict[str, Any]] = []
    chrom_list: list[dict[str, Any]] = []
    deviation_list: list[dict[str, Any]] = []
    samples_list: list[dict[str, Any]] = []
    sample_tis_arrays: list[np.ndarray] = []
    results: dict[str, Any] = {}
    errors: list[str] = []

    ref_rt: np.ndarray | None = None
    ref_int: np.ndarray | None = None
    collect_tis = len(file_paths) > 1

    for i, fpath in enumerate(file_paths):
        fname = (
            display_names[i]
            if display_names and i < len(display_names) and display_names[i]
            else fpath.name
        )
        try:
            raw_rt, raw_int, tis_bins = read_mzml_tic_and_tis(
                fpath, collect_tis=collect_tis
            )
            smooth_int = savitzky_golay(raw_int, half_window=5, poly_order=3)

            shift_sec = 0.0
            if i == 0:
                ref_rt = raw_rt
                ref_int = smooth_int
            elif ref_rt is not None and ref_int is not None:
                shift_sec = estimate_shift_seconds(ref_rt, ref_int, raw_rt, smooth_int)

            deviation_list.append(
                {
                    "filename": fname,
                    "data": [
                        {
                            "rt_min": float(np.min(raw_rt) / 60.0),
                            "deviation_seconds": shift_sec,
                        },
                        {
                            "rt_min": float(np.max(raw_rt) / 60.0),
                            "deviation_seconds": shift_sec,
                        },
                    ],
                }
            )

            sample_data = _build_sample_analysis(
                fpath=fpath,
                fname=fname,
                raw_rt=raw_rt,
                raw_int=raw_int,
                smooth_int=smooth_int,
                shift_sec=shift_sec,
                noise_threshold_percent=noise_threshold_percent,
            )
            samples_list.append(sample_data)
            sample_tis_arrays.append(tis_bins)
            chrom_before_list.append(
                {"filename": fname, "data": sample_data["smoothed_chromatogram_data"]}
            )
            chrom_list.append(
                {"filename": fname, "data": sample_data["aligned_chromatogram_data"]}
            )

            if i == 0:
                results["quantitative_report"] = sample_data["quantitative_report"]
                results["integrated_peaks_details"] = sample_data["integrated_peaks_details"]
                results["top_spectra_data"] = sample_data["top_spectra_data"]
                results["raw_chromatogram_data"] = sample_data["raw_chromatogram_data"]
                results["smoothed_chromatogram_data"] = sample_data["smoothed_chromatogram_data"]

        except Exception as exc:
            logger.exception("Error processing file %s", fname)
            errors.append(f"{fname}: {exc}")
            if i == 0:
                return {
                    "status": "error",
                    "error": f"Failed to process primary file {fname}: {exc}",
                    "results": {},
                }

    results["samples"] = samples_list
    results["chromatograms_before_alignment"] = chrom_before_list
    results["chromatograms_after_alignment"] = chrom_list
    results["retention_time_deviation"] = deviation_list
    results["comparison"] = compute_sample_comparison(samples_list, sample_tis_arrays)

    if errors:
        results["warnings"] = errors

    return {"status": "success", "error": None, "results": results}
