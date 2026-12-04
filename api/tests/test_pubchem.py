"""PubChem enrichment and exact-mass candidates, with a mocked HTTP transport (no network)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Callable
from unittest.mock import patch

import httpx
import numpy as np

os.environ.setdefault("REPORTS_DIR", tempfile.mkdtemp())
os.environ.setdefault("PAYEE_ADDRESS", "")

from app import pubchem  # noqa: E402
from app.config import Settings  # noqa: E402
from app.gcms import read_scan_polarity  # noqa: E402
from app.services import SERVICES, run_service  # noqa: E402
from tests.test_gcms import _write_synthetic_mzml  # noqa: E402

LIMONENE_KEY = "XMGQYMWWDOXHJM-UHFFFAOYSA-N"
PROPS = {
    22311: {
        "CID": 22311, "Title": "Limonene", "IUPACName": "1-methyl-4-prop-1-en-2-ylcyclohexene",
        "MolecularFormula": "C10H16", "MonoisotopicMass": "136.125200510",
        "ConnectivitySMILES": "CC1=CCC(CC1)C(=C)C", "SMILES": "CC1=CCC(CC1)C(=C)C",
        "Charge": 0, "CovalentUnitCount": 1,
    },
    2519: {
        "CID": 2519, "Title": "Caffeine", "MolecularFormula": "C8H10N4O2",
        "MonoisotopicMass": "194.08037557", "Charge": 0, "CovalentUnitCount": 1,
    },
    9001: {  # a salt: two covalent units, never a candidate
        "CID": 9001, "Title": "Some salt", "MolecularFormula": "C2H3O2.Na",
        "MonoisotopicMass": "194.0805", "Charge": 0, "CovalentUnitCount": 2,
    },
    9002: {  # deuterium-labelled standard, never a candidate
        "CID": 9002, "Title": "Caffeine-d3", "MolecularFormula": "C8H7D3N4O2",
        "MonoisotopicMass": "194.0806", "Charge": 0, "CovalentUnitCount": 1,
    },
}


def _properties(request: httpx.Request) -> httpx.Response:
    form = dict(x.split("=", 1) for x in request.content.decode().split("&"))
    cids = [int(c) for c in form["cid"].replace("%2C", ",").split(",")]
    return httpx.Response(200, json={"PropertyTable": {"Properties": [PROPS[c] for c in cids if c in PROPS]}})


def _settings(**kw: Any) -> Settings:
    return Settings(pubchem_timeout_seconds=2.0, pubchem_budget_seconds=20.0, **kw)


class _Base(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        pubchem.clear_cache()
        self.requests: list[httpx.Request] = []
        fast = patch.object(pubchem, "REQUESTS_PER_SECOND", 10_000.0)
        fast.start()
        self.addCleanup(fast.stop)

    def client(self, handler: Callable[[httpx.Request], httpx.Response]) -> httpx.AsyncClient:
        def recording(request: httpx.Request) -> httpx.Response:
            self.requests.append(request)
            return handler(request)

        return httpx.AsyncClient(transport=httpx.MockTransport(recording))


class EnrichTests(_Base):
    async def test_enrich_by_inchikey_batches_properties(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path.endswith(f"/inchikey/{LIMONENE_KEY}/cids/JSON"):
                return httpx.Response(200, json={"IdentifierList": {"CID": [22311]}})
            if path.endswith("/compound/name/cids/JSON"):
                return httpx.Response(200, json={"IdentifierList": {"CID": [2519]}})
            if "/property/" in path:
                return _properties(request)
            return httpx.Response(404, json={"Fault": {"Code": "PUGREST.NotFound"}})

        matches = [
            {"peak_number": 1, "match_name": "Limonene", "inchikey": LIMONENE_KEY},
            {"peak_number": 2, "match_name": "D-Limonene", "inchikey": LIMONENE_KEY.lower()},
            {"peak_number": 3, "match_name": "Caffeine", "inchikey": None},
            {"peak_number": 4, "match_name": "Unknown"},
        ]
        async with self.client(handler) as client:
            await pubchem.enrich_matches(matches, _settings(), client=client)

        limonene = matches[0]["pubchem"]
        self.assertEqual(limonene["cid"], 22311)
        self.assertEqual(limonene["formula"], "C10H16")
        self.assertAlmostEqual(limonene["monoisotopic_mass"], 136.1252, places=4)
        self.assertEqual(limonene["smiles"], "CC1=CCC(CC1)C(=C)C")
        self.assertEqual(limonene["url"], "https://pubchem.ncbi.nlm.nih.gov/compound/22311")
        self.assertIn("/compound/cid/22311/PNG", limonene["image_url"])
        self.assertEqual(matches[1]["pubchem"]["cid"], 22311)
        self.assertEqual(matches[2]["pubchem"]["cid"], 2519)
        self.assertIsNone(matches[3]["pubchem"])

        paths = [r.url.path for r in self.requests]
        # One InChIKey lookup (deduplicated), one name lookup, one batched property request.
        self.assertEqual(sum("/inchikey/" in p for p in paths), 1)
        self.assertEqual(sum(p.endswith("/name/cids/JSON") for p in paths), 1)
        self.assertEqual(sum("/property/" in p for p in paths), 1)
        for r in self.requests:
            self.assertTrue(r.headers["user-agent"].startswith("Invoka-GCMS/"))

        # Cached: a second run sends nothing.
        self.requests.clear()
        again = [{"peak_number": 1, "match_name": "Limonene", "inchikey": LIMONENE_KEY}]
        async with self.client(handler) as client:
            await pubchem.enrich_matches(again, _settings(), client=client)
        self.assertEqual(again[0]["pubchem"]["cid"], 22311)
        self.assertEqual(self.requests, [])

    async def test_timeout_leaves_pubchem_null(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("slow", request=request)

        matches = [{"peak_number": 1, "match_name": "Limonene", "inchikey": LIMONENE_KEY}]
        async with self.client(handler) as client:
            await pubchem.enrich_matches(matches, _settings(), client=client)
        self.assertIsNone(matches[0]["pubchem"])
        # A failed request is not cached as "not found".
        self.assertEqual(pubchem._cid_cache, {})


class MassMathTests(unittest.TestCase):
    def test_ion_assumptions(self) -> None:
        pos = dict(pubchem.neutral_masses(195.0877, "positive"))
        self.assertAlmostEqual(pos["[M+H]+"], 195.0877 - 1.007276, places=5)
        self.assertAlmostEqual(pos["M+•"], 195.0877 + 0.000549, places=5)
        neg = dict(pubchem.neutral_masses(193.0731, "negative"))
        self.assertAlmostEqual(neg["[M-H]-"], 193.0731 + 1.007276, places=5)
        self.assertAlmostEqual(neg["M-•"], 193.0731 - 0.000549, places=5)
        self.assertEqual(set(dict(pubchem.neutral_masses(100.0, None))), {"M+•", "[M+H]+"})

    def test_ppm(self) -> None:
        self.assertAlmostEqual(pubchem.ppm_error(194.0814, 194.0804), 1e-3 / 194.0804 * 1e6)
        low, high = pubchem.mass_window(200.0, 5.0)
        self.assertAlmostEqual(low, 199.999)
        self.assertAlmostEqual(high, 200.001)

    def test_high_resolution_detector(self) -> None:
        def spectra(base_peaks: list[float]) -> list[dict[str, Any]]:
            return [
                {"peak_number": i, "spectrum_data": [{"mz": mz, "relative_intensity": 100.0}, {"mz": 41.0, "relative_intensity": 20.0}]}
                for i, mz in enumerate(base_peaks)
            ]

        accurate = [352.9186, 334.9297, 231.0711, 190.8893, 514.9356]
        self.assertTrue(pubchem.high_resolution_check(spectra(accurate))["high_resolution"])
        # Unit-mass and 0.1-Da data are never searched.
        self.assertFalse(pubchem.high_resolution_check(spectra([73.0, 147.0, 207.0, 281.0]))["high_resolution"])
        self.assertFalse(pubchem.high_resolution_check(spectra([73.1, 147.1, 207.1, 281.1]))["high_resolution"])
        # Accurate but close to whole numbers (e.g. TMS 73.0473): conservative, not searched.
        self.assertFalse(pubchem.high_resolution_check(spectra([73.0473, 147.0261, 207.0329, 75.0266]))["high_resolution"])
        # Too few spectra.
        self.assertFalse(pubchem.high_resolution_check(spectra(accurate[:2]))["high_resolution"])
        # Raw scans on a 0.01 grid override decimals created by averaging.
        self.assertFalse(pubchem.high_resolution_check(spectra(accurate), fine_mz_fraction=0.1)["high_resolution"])


class MassCandidateTests(_Base):
    async def test_candidates_are_filtered_and_scored(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if "/monoisotopic_mass/range/" in path:
                low, high = (float(x) for x in path.split("/range/")[1].split("/")[:2])
                hits = [2519, 9001, 9002] if low <= 194.0804 <= high else []
                return httpx.Response(200, json={"IdentifierList": {"CID": hits}}) if hits else httpx.Response(404)
            if "/property/" in path:
                return _properties(request)
            return httpx.Response(404)

        peaks = [{"peak_number": 7, "rt_minutes": 5.0, "area_percent": 12.0,
                  "spectrum_data": [{"mz": 195.0877, "relative_intensity": 100.0}, {"mz": 138.0662, "relative_intensity": 30.0}]}]
        async with self.client(handler) as client:
            entries = await pubchem.mass_candidates(peaks, "positive", _settings(), client=client)

        by_assumption = {e["assumption"]: e for e in entries}
        protonated = by_assumption["[M+H]+"]
        self.assertEqual(protonated["peak_number"], 7)
        self.assertEqual(protonated["ion_mz"], 195.0877)
        self.assertAlmostEqual(protonated["neutral_mass"], 194.08042, places=4)
        self.assertEqual([c["cid"] for c in protonated["candidates"]], [2519])
        self.assertEqual(protonated["candidates"][0]["name"], "Caffeine")
        self.assertLess(abs(protonated["candidates"][0]["ppm_error"]), 1.0)
        self.assertEqual(by_assumption["M+•"]["candidates"], [])

    async def test_end_to_end_negative_high_res_run(self) -> None:
        """A negative-mode high-res run without library matches gets M-• and [M-H]- candidates; a
        PubChem timeout still lets the run succeed."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "neg.mzML"
            rt = np.arange(0.0, 300.0, 0.5)
            _write_synthetic_mzml(
                path,
                rt,
                [
                    (60.0, 3.0, 10000.0, [(352.9186, 1.0), (190.8963, 0.3)]),
                    (140.0, 3.0, 8000.0, [(334.9297, 1.0), (78.6102, 0.2)]),
                    (220.0, 3.0, 6000.0, [(231.0711, 1.0), (149.7590, 0.2)]),
                ],
            )
            text = path.read_text().replace(
                '<scanList count="1">', '<cvParam accession="MS:1000129" name="negative scan" value=""/><scanList count="1">'
            )
            path.write_text(text)
            self.assertEqual(read_scan_polarity(path)["polarity"], "negative")

            def handler(request: httpx.Request) -> httpx.Response:
                if "/monoisotopic_mass/range/" in request.url.path:
                    return httpx.Response(200, json={"IdentifierList": {"CID": [2519]}})
                if "/property/" in request.url.path:
                    return _properties(request)
                return httpx.Response(404)

            def timeout(request: httpx.Request) -> httpx.Response:
                raise httpx.ConnectTimeout("down", request=request)

            settings = _settings()
            # The synthetic file's first scans hold only a unit-mass baseline ion (m/z 50.0), so the
            # raw-scan precision check is skipped here and the peak spectra decide.
            scan_info = {"polarity": "negative", "fine_mz_fraction": None, "scans_read": 20}
            with patch("app.services.identify_top_peaks", return_value=[]), \
                    patch.object(pubchem, "read_scan_polarity", return_value=scan_info), \
                    patch.object(pubchem, "_TRANSPORT", httpx.MockTransport(handler)):
                output = await run_service(SERVICES["gcms-identify"], [path], ["neg.mzML"], 2.5, settings)
            results = output["results"]
            self.assertTrue(results["mass_search"]["high_resolution"])
            self.assertEqual(results["mass_search"]["polarity"], "negative")
            self.assertEqual({e["assumption"] for e in results["mass_candidates"]}, {"M-•", "[M-H]-"})
            self.assertEqual(len({e["peak_number"] for e in results["mass_candidates"]}), 3)
            # The mock returns caffeine for every mass: it is outside each +/-5 ppm window, so dropped.
            for entry in results["mass_candidates"]:
                self.assertEqual(entry["candidates"], [])
                self.assertNotIn("error", entry)

            pubchem.clear_cache()
            match = {"peak_number": 1, "match_name": "Limonene", "inchikey": LIMONENE_KEY, "similarity_score": 0.9}
            with patch("app.services.identify_top_peaks", return_value=[match]), \
                    patch.object(pubchem, "read_scan_polarity", return_value=scan_info), \
                    patch.object(pubchem, "_TRANSPORT", httpx.MockTransport(timeout)):
                output = await run_service(SERVICES["gcms-identify"], [path], ["neg.mzML"], 2.5, settings)
            self.assertEqual(output["status"], "success")
            self.assertIsNone(output["results"]["library_matches"][0]["pubchem"])
            self.assertTrue(all(e.get("error") for e in output["results"]["mass_candidates"]))

            # PUBCHEM_LOOKUPS=0: no PubChem keys at all.
            with patch("app.services.identify_top_peaks", return_value=[]):
                output = await run_service(
                    SERVICES["gcms-identify"], [path], ["neg.mzML"], 2.5, _settings(pubchem_lookups=False)
                )
            self.assertNotIn("mass_candidates", output["results"])


if __name__ == "__main__":
    unittest.main()
