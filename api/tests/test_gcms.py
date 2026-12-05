"""Unit tests for pure-Python GC-MS analysis and MoNA client."""

from __future__ import annotations

import base64
import gzip
import json
import tempfile
import unittest
import zlib
from pathlib import Path

import httpx
from typing import Any

import numpy as np

from app.config import Settings
from app.gcms import (
    analyze_gcms_files,
    downsample_chrom,
    estimate_shift_seconds,
    read_mzml_scans_by_index,
    read_mzml_tic,
    savitzky_golay,
    smoothing_half_window,
)
from app.mona import identify_top_peaks


def _encode_array(arr: np.ndarray, *, compress: bool = True, float32: bool = False) -> str:
    dtype = np.dtype("<f4") if float32 else np.dtype("<f8")
    raw = arr.astype(dtype).tobytes()
    if compress:
        raw = zlib.compress(raw)
    return base64.b64encode(raw).decode("ascii")


def _write_synthetic_mzml(
    path: Path,
    rt_seconds: np.ndarray,
    peak_specs: list[tuple[float, float, float, list[tuple[float, float]]]],
    *,
    rt_in_minutes: bool = False,
    compress: bool = True,
    include_header_tic: bool = True,
    gzip_file: bool = False,
    scan_ids: list[str] | None = None,
    scan_scale: list[float] | None = None,
    precursor_scans: set[int] | None = None,
    baseline: Any = None,
) -> None:
    """Create a synthetic mzML file with Gaussian chromatographic peaks and mass spectra."""
    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<mzML xmlns="http://psi.hupo.org/ms/mzml" version="1.1.0">',
        '  <run id="test_run">',
        f'    <spectrumList count="{len(rt_seconds)}">',
    ]

    precision_acc = "MS:1000523"  # 64-bit float
    comp_acc = "MS:1000574" if compress else "MS:1000576"

    for idx, rt_sec in enumerate(rt_seconds):
        # Baseline + sum of Gaussian peaks
        scan_mzs: list[float] = [50.0]
        scan_ints: list[float] = [10.0 + (float(baseline(rt_sec)) if baseline else 0.0)]

        for center_sec, sigma_sec, height, fragments in peak_specs:
            amp = height * float(np.exp(-0.5 * ((rt_sec - center_sec) / sigma_sec) ** 2))
            if amp > 1.0:
                for mz_val, rel in fragments:
                    scan_mzs.append(mz_val)
                    scan_ints.append(amp * rel)

        mz_arr = np.asarray(scan_mzs, dtype=np.float64)
        int_arr = np.asarray(scan_ints, dtype=np.float64) * (scan_scale[idx] if scan_scale else 1.0)
        tic_val = float(np.sum(int_arr))

        rt_val = rt_sec / 60.0 if rt_in_minutes else rt_sec
        unit_acc = "UO:0000031" if rt_in_minutes else "UO:0000010"
        unit_name = "minute" if rt_in_minutes else "second"

        scan_id = scan_ids[idx] if scan_ids else f"scan={idx + 1}"
        lines.append(f'      <spectrum index="{idx}" id="{scan_id}" defaultArrayLength="{mz_arr.size}">')
        if include_header_tic:
            lines.append(f'        <cvParam accession="MS:1000285" name="total ion current" value="{tic_val:.4f}"/>')
        lines.append('        <scanList count="1"><scan>')
        lines.append(
            f'          <cvParam accession="MS:1000016" name="scan start time" '
            f'value="{rt_val:.6f}" unitAccession="{unit_acc}" unitName="{unit_name}"/>'
        )
        lines.append('        </scan></scanList>')
        if precursor_scans and idx in precursor_scans:
            lines.append('        <precursorList count="1"><precursor><selectedIonList count="1"><selectedIon>')
            lines.append('          <cvParam accession="MS:1000744" name="selected ion m/z" value="73.0"/>')
            lines.append('        </selectedIon></selectedIonList></precursor></precursorList>')
        lines.append('        <binaryDataArrayList count="2">')
        lines.append('          <binaryDataArray>')
        lines.append(f'            <cvParam accession="{precision_acc}" name="64-bit float"/>')
        lines.append(f'            <cvParam accession="{comp_acc}" name="compression"/>')
        lines.append('            <cvParam accession="MS:1000514" name="m/z array"/>')
        lines.append(f'            <binary>{_encode_array(mz_arr, compress=compress)}</binary>')
        lines.append('          </binaryDataArray>')
        lines.append('          <binaryDataArray>')
        lines.append(f'            <cvParam accession="{precision_acc}" name="64-bit float"/>')
        lines.append(f'            <cvParam accession="{comp_acc}" name="compression"/>')
        lines.append('            <cvParam accession="MS:1000515" name="intensity array"/>')
        lines.append(f'            <binary>{_encode_array(int_arr, compress=compress)}</binary>')
        lines.append('          </binaryDataArray>')
        lines.append('        </binaryDataArrayList>')
        lines.append('      </spectrum>')

    lines.extend(["    </spectrumList>", "  </run>", "</mzML>"])
    xml_bytes = "\n".join(lines).encode("utf-8")
    if gzip_file:
        with gzip.open(path, "wb") as fh:
            fh.write(xml_bytes)
    else:
        path.write_bytes(xml_bytes)


class GcmsAnalysisTests(unittest.TestCase):
    def test_savitzky_golay_preserves_quadratic(self) -> None:
        x = np.linspace(-5.0, 5.0, 51)
        y = 2.0 * x * x - 3.0 * x + 10.0
        smoothed = savitzky_golay(y, half_window=5, poly_order=3)
        # Interior points of a quadratic polynomial must be preserved exactly
        np.testing.assert_allclose(smoothed[5:-5], y[5:-5], atol=1e-9)

    def test_downsample_preserves_max_and_count(self) -> None:
        rt = np.linspace(0.0, 600.0, 5000)
        intensity = np.zeros_like(rt)
        intensity[2500] = 99999.0
        downsampled = downsample_chrom(rt, intensity, n_out=2000)
        self.assertEqual(len(downsampled), 2000)
        self.assertEqual(max(p["intensity"] for p in downsampled), 99999.0)

    def test_mzml_minute_units_and_gzip_no_header_tic(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mzml_gz = Path(tmp) / "sample.mzML.gz"
            rt = np.arange(0.0, 120.0, 1.0)
            peaks = [(60.0, 4.0, 5000.0, [(73.0, 1.0), (147.0, 0.5)])]
            _write_synthetic_mzml(
                mzml_gz,
                rt,
                peaks,
                rt_in_minutes=True,
                compress=False,
                include_header_tic=False,
                gzip_file=True,
            )
            parsed_rt, parsed_tic = read_mzml_tic(mzml_gz)
            np.testing.assert_allclose(parsed_rt, rt, atol=1e-3)
            self.assertGreater(np.max(parsed_tic), 7000.0)

            scans = read_mzml_scans_by_index(mzml_gz, {60})
            self.assertIn(60, scans)
            mz_arr, _ = scans[60]
            self.assertIn(73.0, mz_arr)

    def test_single_and_multi_file_alignment_analysis(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            rt = np.arange(0.0, 300.0, 0.5)
            peaks_ref = [
                (90.0, 3.0, 10000.0, [(73.0, 1.0), (147.0, 0.6), (207.0, 0.2)]),
                (210.0, 4.0, 5000.0, [(57.0, 1.0), (85.0, 0.4)]),
            ]
            # File 2 is delayed by +6.0 seconds relative to File 1
            peaks_shifted = [
                (96.0, 3.0, 10000.0, [(73.0, 1.0)]),
                (216.0, 4.0, 5000.0, [(57.0, 1.0)]),
            ]
            f1 = tmp_path / "sample1.mzML"
            f2 = tmp_path / "sample2.mzML"
            _write_synthetic_mzml(f1, rt, peaks_ref)
            _write_synthetic_mzml(f2, rt, peaks_shifted)

            out = analyze_gcms_files([f1, f2], noise_threshold_percent=2.5)
            self.assertEqual(out["status"], "success")
            res = out["results"]

            self.assertEqual(len(res["quantitative_report"]), 2)
            self.assertEqual(res["quantitative_report"][0]["peak_number"], 1)
            self.assertAlmostEqual(res["quantitative_report"][0]["rt_minutes"], 1.5, places=1)
            self.assertEqual(len(res["top_spectra_data"]), 2)
            self.assertIn("rt_minutes", res["top_spectra_data"][0])
            self.assertEqual(len(res["chromatograms_before_alignment"]), 2)
            self.assertEqual(len(res["chromatograms_after_alignment"]), 2)
            self.assertEqual(len(res["samples"]), 2)
            self.assertEqual(len(res["samples"][1]["quantitative_report"]), 2)
            self.assertEqual(len(res["samples"][1]["top_spectra_data"]), 2)

            # File 2 should receive approximately -6.0 seconds shift to align back to File 1
            dev_f2 = res["retention_time_deviation"][1]["data"][0]["deviation_seconds"]
            self.assertAlmostEqual(dev_f2, -6.0, delta=0.5)

            # Statistical comparison checks
            comp = res["comparison"]
            self.assertIsNotNone(comp)
            self.assertGreater(comp["tic_metrics"]["pearson_r"], 0.95)
            self.assertGreater(comp["tic_metrics"]["cosine_similarity"], 0.95)
            self.assertEqual(comp["peak_matching"]["matched_count"], 2)
            self.assertGreater(len(comp["spectral_pca"]["scores"]), 0)
            self.assertGreater(len(comp["whole_sample_pca"]["rt_loadings"]), 0)
            self.assertGreater(len(comp["tis_comparison"]["sample1_tis"]), 0)

            # Verify helper directly too
            rt1, tic1 = read_mzml_tic(f1)
            rt2, tic2 = read_mzml_tic(f2)
            self.assertAlmostEqual(estimate_shift_seconds(rt1, tic1, rt2, tic2), -6.0, delta=0.5)

    def test_comparison_distinguishes_different_samples(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            rt = np.arange(0.0, 240.0, 0.5)
            f1 = tmp_path / "a.mzML"
            f2 = tmp_path / "b.mzML"
            _write_synthetic_mzml(
                f1,
                rt,
                [(60.0, 3.0, 10000.0, [(73.0, 1.0), (147.0, 0.5)])],
            )
            _write_synthetic_mzml(
                f2,
                rt,
                [(180.0, 3.0, 10000.0, [(91.0, 1.0), (119.0, 0.7)])],
            )
            out = analyze_gcms_files([f1, f2], noise_threshold_percent=2.5)
            comp = out["results"]["comparison"]
            self.assertEqual(comp["verdict"]["level"], "low")
            self.assertLess(comp["tis_comparison"]["cosine_similarity"], 0.2)
            self.assertEqual(comp["peak_matching"]["matched_count"], 0)


class MonaClientTests(unittest.IsolatedAsyncioTestCase):
    async def test_identify_top_peaks_parses_hits_and_handles_errors(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            if "73.0000:100" in body["spectrum"]:
                return httpx.Response(
                    200,
                    json=[
                        {
                            "score": 0.912,
                            "hit": {
                                "compound": [{"names": [{"name": "Limonene"}]}],
                                "spectrum": "73.0000:100 147.0000:60",
                            },
                        }
                    ],
                )
            return httpx.Response(500, text="Upstream error")

        settings = Settings(
            mona_api_url="https://mona.example/rest/similarity/search",
            mona_concurrency=2,
            mona_timeout_seconds=5.0,
        )
        spectra = [
            {
                "peak_number": 1,
                "spectrum_data": [
                    {"mz": 73.0, "relative_intensity": 100.0},
                    {"mz": 147.0, "relative_intensity": 60.0},
                ],
            },
            {
                "peak_number": 2,
                "spectrum_data": [{"mz": 99.0, "relative_intensity": 100.0}],
            },
        ]

        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            matches = await identify_top_peaks(spectra, settings, client=client)

        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["peak_number"], 1)
        self.assertEqual(matches[0]["match_name"], "Limonene")
        self.assertAlmostEqual(matches[0]["similarity_score"], 0.912)
        self.assertEqual(len(matches[0]["library_spectrum"]), 2)
        self.assertEqual(matches[0]["match_score"], 912)
        self.assertIsNone(matches[0]["reverse_score"])
        self.assertEqual(matches[0]["library_source"], "MoNA online similarity search")
        self.assertEqual(matches[0]["alternatives"], [])


if __name__ == "__main__":
    unittest.main()


class ChromatographyLikeSoftwareTest(unittest.TestCase):
    def test_interleaved_scan_functions_use_the_full_scan(self) -> None:
        """Waters-style runs interleave full scans with small targeted scans. Only the full scan
        is chromatographed; summing both gives a saw-tooth with hundreds of fake peaks."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "interleaved.mzML"
            rt = np.arange(0.0, 300.0, 0.5)
            ids = [f"function={1 if i % 4 == 0 else 2} process=0 scan={i // 4 + 1}" for i in range(rt.size)]
            scale = [1.0 if i % 4 == 0 else 0.01 for i in range(rt.size)]
            targeted = {i for i in range(rt.size) if i % 4}
            _write_synthetic_mzml(
                path, rt, [(120.0, 3.0, 10000.0, [(73.0, 1.0), (147.0, 0.5)])],
                scan_ids=ids, scan_scale=scale, precursor_scans=targeted,
            )
            out = analyze_gcms_files([path], noise_threshold_percent=2.5)
            sample = out["results"]["samples"][0]
            self.assertEqual(sample["scan_selection"]["used_group"], "function 1")
            self.assertEqual(sample["scan_selection"]["used_scans"], 150)
            self.assertEqual(sample["scan_selection"]["file_scans"], 600)
            self.assertEqual(len(sample["quantitative_report"]), 1)
            self.assertAlmostEqual(sample["quantitative_report"][0]["rt_minutes"], 2.0, delta=0.02)

    def test_peak_on_a_rising_baseline_is_measured_above_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "drift.mzML"
            rt = np.arange(0.0, 600.0, 0.5)
            height, sigma = 5000.0, 3.0
            _write_synthetic_mzml(
                path, rt, [(300.0, sigma, height, [(73.0, 1.0)])], baseline=lambda t: 2000.0 + 4.0 * t,
            )
            out = analyze_gcms_files([path], noise_threshold_percent=2.5)
            sample = out["results"]["samples"][0]
            self.assertEqual(len(sample["quantitative_report"]), 1)
            peak = sample["integrated_peaks_details"][0]
            self.assertEqual(peak["peak_type"], "BB")
            self.assertAlmostEqual(peak["peak_height"], height, delta=0.05 * height)
            expected_area = height * sigma * np.sqrt(2 * np.pi)
            self.assertAlmostEqual(peak["peak_area"], expected_area, delta=0.1 * expected_area)
            fwhm = 2 * np.sqrt(2 * np.log(2)) * sigma / 60.0
            self.assertAlmostEqual(peak["width_half_height_min"], fwhm, delta=0.15 * fwhm)
            # The spectrum loses the baseline ion (m/z 50) to background subtraction.
            mzs = [round(p["mz"]) for p in sample["top_spectra_data"][0]["spectrum_data"]]
            self.assertIn(73, mzs)
            self.assertNotIn(50, mzs)

    def test_sparse_scans_are_not_over_smoothed(self) -> None:
        rt = np.arange(0.0, 600.0, 3.2)
        self.assertEqual(smoothing_half_window(rt), 1)
        self.assertEqual(smoothing_half_window(np.arange(0.0, 60.0, 0.05)), 5)


def _trace(groups):
    import numpy as np

    from app.gcms import ScanTrace

    empty = np.empty(0)
    return ScanTrace(rt=empty, tic=empty, tis=empty, scan_index=empty, used_group=groups[0]["group"], groups=groups, file_scans=1901)


def test_no_full_scan_warning_only_when_every_group_is_targeted():
    from app.gcms import no_full_scan_warning

    targeted = [
        {"group": "function 1", "scans": 238, "signal_percent": 60.0, "targeted": True, "used": True},
        {"group": "function 2", "scans": 1663, "signal_percent": 40.0, "targeted": True, "used": False},
    ]
    note = no_full_scan_warning("file.mzML", _trace(targeted))
    assert note and "no full-scan data" in note and "1901" in note and "function 1" in note

    mixed = [dict(targeted[0], targeted=False), targeted[1]]
    assert no_full_scan_warning("file.mzML", _trace(mixed)) is None
