"""Tests for the service catalog, ENS records, reports and the MCP endpoint."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

_tmp = tempfile.TemporaryDirectory()
os.environ["REPORTS_DIR"] = _tmp.name
os.environ["ENS_PARENT_NAME"] = "invoka.eth"
os.environ["PUBLIC_URL"] = "https://api.example.org"
# Tests must not depend on the developer's api/.env (dotenv never overrides these).
os.environ["PAYEE_ADDRESS"] = ""
os.environ["BUYER_AGENT_ADDRESS"] = ""
os.environ["AI_API_KEY"] = ""
os.environ["AI_MODEL"] = ""

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.reports import json_sha256  # noqa: E402
from app.services import RECORD_PREFIX, SERVICES  # noqa: E402
from tests.test_gcms import _write_synthetic_mzml  # noqa: E402

RT = np.arange(0.0, 300.0, 0.5)
PEAKS = [
    (90.0, 3.0, 10000.0, [(73.0, 1.0), (147.0, 0.6)]),
    (210.0, 4.0, 5000.0, [(57.0, 1.0), (85.0, 0.4)]),
]
MCP_HEADERS = {"accept": "application/json, text/event-stream"}


def _mzml_bytes() -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "s.mzML"
        _write_synthetic_mzml(path, RT, PEAKS)
        return path.read_bytes()


class ServiceApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.client = TestClient(app, base_url="http://localhost")
        cls.client.__enter__()
        cls.mzml = _mzml_bytes()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client.__exit__(None, None, None)

    def test_services_and_ens_records(self) -> None:
        listed = self.client.get("/services").json()
        self.assertEqual({s["label"] for s in listed}, set(SERVICES))

        records = self.client.get("/ens/records").json()
        parent = records["parent"]
        self.assertEqual(parent["name"], "invoka.eth")
        self.assertEqual(
            parent["records"][f"{RECORD_PREFIX}.services"], ",".join(SERVICES)
        )
        profile = next(s for s in records["services"] if s["name"].startswith("gcms-profile."))
        self.assertEqual(profile["name"], "gcms-profile.invoka.eth")
        self.assertEqual(
            profile["records"]["agent-endpoint[mcp]"], "https://api.example.org/mcp"
        )
        compact = json.loads(profile["records"][f"{RECORD_PREFIX}.service"])
        self.assertEqual(compact["files"], "1")
        self.assertEqual(len(profile["records"][f"{RECORD_PREFIX}.code"]), 64)

    def test_run_upload_writes_report(self) -> None:
        res = self.client.post(
            "/services/gcms-profile/run",
            files=[("files", ("sample.mzML", self.mzml, "application/xml"))],
        )
        self.assertEqual(res.status_code, 200, res.text)
        report = res.json()["report"]
        self.assertEqual(report["service"], "gcms-profile.invoka.eth")
        self.assertEqual(len(report["summary"]["top_peaks"]), 2)
        self.assertEqual(len(report["inputs"][0]["sha256"]), 64)

        listed = self.client.get("/services/gcms-profile/reports").json()
        self.assertGreaterEqual(listed["stats"]["runs"], 1)
        self.assertEqual(self.client.get(f"/reports/{report['id']}").json()["id"], report["id"])
        full = self.client.get(f"/reports/{report['id']}/result").json()
        self.assertEqual(full["status"], "success")

    def test_compare_needs_two_files(self) -> None:
        res = self.client.post(
            "/services/gcms-compare/run",
            files=[("files", ("a.mzML", self.mzml, "application/xml"))],
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(self.client.get("/services/nope").status_code, 404)
        self.assertEqual(self.client.get("/reports/../etc").status_code, 404)

    def test_demo_only_runs_bundled_fixture_and_reuses_report(self) -> None:
        with patch.dict(os.environ, {"INVOKA_DEMO_ONLY": "1"}):
            base = "/services/gcms-profile"
            self.assertEqual([s["label"] for s in self.client.get("/services").json()], ["gcms-profile"])
            self.assertEqual(self.client.get(base).json()["input"]["mode"], "demo")
            self.assertEqual(self.client.post(f"{base}/run").status_code, 403)
            self.assertEqual(self.client.post(f"{base}/run-from-urls").status_code, 403)
            self.assertEqual(self.client.get("/services/gcms-identify").status_code, 404)
            response = self.client.post(f"{base}/run-demo")
            self.assertEqual(response.status_code, 200, response.text)
            report, result = (response.json()[key] for key in ("report", "result"))
            self.assertEqual(len(report["summary"]["top_peaks"]), 2)
            self.assertEqual(report["result_sha256"], json_sha256(result))
            self.assertEqual(self.client.get(f"/reports/{report['id']}/result").json(), result)
            self.assertEqual(self.client.post(f"{base}/run-demo").json()["report"], report)
            self.assertEqual(self.client.get(f"{base}/reports").json()["reports"], [report])

    def test_mcp_lists_tools(self) -> None:
        init = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "test", "version": "0"},
            },
        }
        res = self.client.post("/mcp", json=init, headers=MCP_HEADERS)
        self.assertEqual(res.status_code, 200, res.text)
        res = self.client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            headers=MCP_HEADERS,
        )
        self.assertEqual(res.status_code, 200, res.text)
        names = {t["name"] for t in res.json()["result"]["tools"]}
        self.assertEqual(names, {"list_services", "run_service", "quote", "get_reports", "get_report", "ai_report"})


if __name__ == "__main__":
    unittest.main()
