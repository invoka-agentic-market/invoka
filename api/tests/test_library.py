"""Local GC-MS library search (app/library.py) and the gcms-identify path without network."""

from __future__ import annotations

import hashlib
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import httpx
import numpy as np

from app import library
from app.config import Settings
from app.services import SERVICES, code_sha256, run_service
from test_gcms import _write_synthetic_mzml

TOLUENE = [(91, 100), (92, 62), (65, 8), (39, 5), (63, 5), (51, 4), (89, 4), (93, 4)]


def _points(pairs):
    return [{"mz": float(m), "relative_intensity": float(i)} for m, i in pairs]


class LibraryFileTests(unittest.TestCase):
    def test_sidecar_pins_the_library_file(self) -> None:
        info = json.loads(library.SIDECAR_FILE.read_text())
        self.assertEqual(hashlib.sha256(library.LIBRARY_FILE.read_bytes()).hexdigest(), info["sha256"])
        lib = library.load_library()
        self.assertIsNotNone(lib)
        self.assertEqual(lib.size, info["records"])
        self.assertLess(library.LIBRARY_FILE.stat().st_size, 15 * 1024 * 1024)

    def test_code_hash_covers_the_library_version(self) -> None:
        from app import services

        self.assertIn("library.py", services._CODE_FILES)
        self.assertIn("spectral_library/gcms_ei_library.json", services._CODE_FILES)
        self.assertRegex(code_sha256(), r"^[0-9a-f]{64}$")


class MatchingTests(unittest.TestCase):
    def test_library_spectra_with_noise_find_themselves(self) -> None:
        lib = library.load_library()
        rng = np.random.default_rng(7)
        picks = rng.choice(lib.size, 25, replace=False)
        spectra = []
        for n, i in enumerate(picks, start=1):
            noisy = [
                {"mz": p["mz"] + rng.normal(0, 0.05), "relative_intensity": p["intensity"] * rng.uniform(0.9, 1.1)}
                for p in lib.spectrum(int(i))
            ]
            spectra.append({"peak_number": n, "spectrum_data": noisy})
        started = time.perf_counter()
        matches = library.match_spectra(spectra, min_score=700)
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 1.0)
        by_peak = {m["peak_number"]: m for m in matches}
        for n, i in enumerate(picks, start=1):
            hit = by_peak[n]
            self.assertGreater(hit["match_score"], 900, lib.names[i])
            self.assertEqual(lib.compound_key(int(i)), (hit["inchikey"] or "")[:14] or hit["match_name"].lower())
            self.assertAlmostEqual(hit["similarity_score"], hit["match_score"] / 1000.0, places=3)

    def test_output_contract(self) -> None:
        [hit] = library.match_spectra([{"peak_number": 3, "spectrum_data": _points(TOLUENE)}])
        self.assertEqual(hit["match_name"].lower(), "toluene")
        self.assertEqual(hit["inchikey"], "YXFVVABEGXRONW-UHFFFAOYSA-N")
        self.assertEqual(hit["formula"], "C7H8")
        self.assertAlmostEqual(hit["exact_mass"], 92.0626, places=3)
        for key, kind in {
            "peak_number": int, "match_name": str, "similarity_score": float, "match_score": int,
            "reverse_score": int, "library_id": str, "library_source": str, "library_spectrum": list,
            "alternatives": list,
        }.items():
            self.assertIsInstance(hit[key], kind, key)
        self.assertTrue(hit["library_source"].startswith("MoNA GC-MS (local copy, "))
        self.assertEqual(set(hit["library_spectrum"][0]), {"mz", "intensity"})
        self.assertLessEqual(len(hit["alternatives"]), 4)
        for alt in hit["alternatives"]:
            self.assertTrue({"match_name", "match_score", "inchikey", "formula"} <= set(alt))
            self.assertNotEqual(alt["inchikey"], hit["inchikey"])

    def test_spectrum_without_counterpart_is_not_reported(self) -> None:
        odd = _points([(613, 100), (587, 35), (541, 80), (499, 20), (451, 55), (403, 15), (389, 70), (211, 10)])
        self.assertEqual(library.match_spectra([{"peak_number": 1, "spectrum_data": odd}]), [])
        # A single heavy shared ion must not make a match on its own.
        sparse = _points([(31, 100), (47, 60), (97, 40), (163, 90), (229, 30), (331, 70)])
        self.assertEqual(library.match_spectra([{"peak_number": 1, "spectrum_data": sparse}]), [])

    def test_spectra_with_too_few_ions_are_skipped(self) -> None:
        two = _points([(91, 100), (92, 60)])
        self.assertEqual(library.search([two, []]), [[], []])


class IdentifyWithoutNetworkTests(unittest.IsolatedAsyncioTestCase):
    async def test_identify_works_with_mona_unreachable(self) -> None:
        async def no_network(*args, **kwargs):
            raise httpx.ConnectError("network disabled in tests")

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "toluene.mzML"
            rt = np.arange(0.0, 240.0, 0.5)
            _write_synthetic_mzml(path, rt, [(120.0, 3.0, 50000.0, [(float(m), i / 100.0) for m, i in TOLUENE])])
            for online in (False, True):
                settings = Settings(mona_online=online, mona_api_url="https://mona.invalid/search", mona_timeout_seconds=1.0, pubchem_lookups=False)
                with mock.patch.object(httpx.AsyncClient, "post", side_effect=no_network) as post:
                    out = await run_service(SERVICES["gcms-identify"], [path], ["toluene.mzML"], 2.5, settings)
                results = out["results"]
                names = [m["match_name"].lower() for m in results["library_matches"]]
                self.assertIn("toluene", names)
                self.assertTrue(results["spectral_library"]["available"])
                self.assertEqual(post.called, False)  # the local hit leaves nothing for MoNA to do

            # With MONA_ONLINE=1 and a peak the local library cannot identify, MoNA is tried,
            # fails, and the run still succeeds.
            settings = Settings(mona_online=True, mona_api_url="https://mona.invalid/search", mona_timeout_seconds=1.0)
            spectra = [{"peak_number": 1, "spectrum_data": _points([(613, 100), (541, 80), (389, 70)])}]
            with mock.patch.object(httpx.AsyncClient, "post", side_effect=no_network) as post:
                self.assertEqual(await library.identify_peaks(spectra, settings), [])
            self.assertTrue(post.called)


if __name__ == "__main__":
    unittest.main()
