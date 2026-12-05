"""Hosted (Vercel) mode: records in private Blob storage, runs on the user's own uploads, x402."""

from __future__ import annotations

import os
import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest import mock

from vercel import blob

from tests.test_payments import ENV, PAYER, TX, signed_payload

SECRET = "s" * 40

USER = "0x" + "ab" * 20
OTHER = "0x" + "cd" * 20


class FakeBlob:
    """In-memory private Blob store with the calls the API uses."""

    def __init__(self) -> None:
        self.data: dict[str, bytes] = {}

    async def get_blob(self, path, *, access):
        if path not in self.data:
            raise blob.BlobNotFoundError("missing")
        return SimpleNamespace(body=self.data[path])

    async def put_blob(self, path, body, *, access, content_type=None, allow_overwrite=False, **_):
        if path in self.data and not allow_overwrite:
            raise blob.BlobPreconditionFailedError("exists")
        self.data[path] = bytes(body)

    async def delete_blob(self, path, **_):
        self.data.pop(path, None)

    async def query_blobs(self, *, prefix=None, page_size=None, cursor=None):
        for path in sorted(self.data):
            if path.startswith(prefix or ""):
                yield SimpleNamespace(pathname=path)

    def stream_blob(self, path, *, access):
        @asynccontextmanager
        async def ctx():
            if path not in self.data:
                raise blob.BlobNotFoundError("missing")
            body = self.data[path]

            async def chunks():
                for i in range(0, len(body), 65536):
                    yield body[i:i + 65536]

            yield chunks()

        return ctx()

    def patches(self):
        return [mock.patch.object(blob, n, getattr(self, n))
                for n in ("get_blob", "put_blob", "delete_blob", "query_blobs", "stream_blob")]


class HostedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.store = FakeBlob()
        self.env = mock.patch.dict(os.environ, {**ENV, "VERCEL": "1", "VERCEL_ENV": "preview",
                                                "PUBLIC_URL": "https://invoka.test", "INVOKA_DEMO_ONLY": "",
                                                "INVOKA_INTERNAL_API_SECRET": SECRET})
        self.env.start()
        self.patches = self.store.patches()
        for p in self.patches:
            p.start()
        from fastapi.testclient import TestClient

        from app.main import app
        from tests.test_services import _mzml_bytes

        self.client = TestClient(app, base_url="https://invoka.test")
        self.upload = f"invoka-uploads/preview/{USER}/{'1' * 32}/leaf.mzML"
        self.store.data[self.upload] = _mzml_bytes()

    def tearDown(self) -> None:
        for p in self.patches:
            p.stop()
        self.env.stop()

    def _facilitator(self):
        async def fake(settings, path, payload, requirements):
            if path == "verify":
                return {"isValid": True, "payer": PAYER}
            return {"success": True, "payer": PAYER, "transaction": TX, "network": "eip155:84532"}

        return mock.patch("app.payments._facilitator", fake)

    def _run(self, uploads, header=None, user=USER):
        headers = {"PAYMENT-SIGNATURE": header} if header else {}
        body = {"uploads": uploads, "user": user, "include_result": True, "goal": "What is in it?"}
        return self.client.post("/services/gcms-profile/run-from-urls", json=body, headers=headers)

    def test_not_demo_on_vercel(self) -> None:
        records = self.client.get("/ens/records").json()
        from app.services import SERVICES

        names = [s["name"] for s in records["services"]]
        self.assertEqual(len(names), len(SERVICES))
        self.assertTrue(any(n.startswith("ld50-fit.") for n in names), names)
        profile = records["services"][0]["records"]
        self.assertEqual(profile["xyz.invoka.price"], "0.50 USDC")
        self.assertTrue(profile["url"].startswith("https://invoka.test/"))

    def test_paid_run_on_upload(self) -> None:
        probe = self._run([self.upload])
        self.assertEqual(probe.status_code, 402, probe.text)
        header = signed_payload(probe.json()["accepts"][0])
        from app.payments import encode_header

        header = encode_header(header)
        with self._facilitator():
            res = self._run([self.upload], header)
            self.assertEqual(res.status_code, 200, res.text)
            # One signature pays for one run, also with Blob claims.
            self.assertEqual(self._run([self.upload], header).status_code, 402)
        report = res.json()["report"]
        self.assertEqual(report["payment"]["tx"], TX)
        self.assertEqual(report["user"], USER)
        self.assertIn(f"invoka-data/preview/reports/{report['id']}.json", self.store.data)
        # Readable after the function instance is gone: everything is in Blob.
        # The web app (with the shared secret) reads the whole run.
        web = {"x-invoka-internal-token": SECRET}
        full = self.client.get(f"/reports/{report['id']}", headers=web).json()
        self.assertEqual((full["id"], full["user"]), (report["id"], USER))
        self.assertIn("summary", full)
        self.assertEqual(self.client.get(f"/reports/{report['id']}/result", headers=web).status_code, 200)
        mine = self.client.get(f"/users/{USER}/reports", headers=web).json()["reports"]
        self.assertEqual([r["id"] for r in mine], [report["id"]])
        # Anyone else sees the track record (hashes, payment) but not who asked or what came out.
        for headers in ({}, {"x-invoka-internal-token": "wrong"}):
            public = self.client.get(f"/reports/{report['id']}", headers=headers).json()
            self.assertEqual(public["result_sha256"], report["result_sha256"])
            self.assertEqual(public["payment"]["tx"], TX)
            for hidden in ("user", "summary", "params", "result_url"):
                self.assertNotIn(hidden, public)
            self.assertNotIn("name", public["inputs"][0])
            self.assertEqual(self.client.get(f"/reports/{report['id']}/result", headers=headers).status_code, 403)
            self.assertEqual(self.client.get(f"/reports/{report['id']}/ai-report", headers=headers).status_code, 403)
            self.assertEqual(self.client.get(f"/users/{USER}/reports", headers=headers).status_code, 403)
        track = self.client.get("/services/gcms-profile/reports").json()
        self.assertEqual(track["stats"]["runs"], 1)
        self.assertNotIn("user", track["reports"][0])
        self.assertNotIn("summary", track["reports"][0])

    def test_table_upload_for_ld50_fit(self) -> None:
        table = f"invoka-uploads/preview/{USER}/{'3' * 32}/doses.csv"
        self.store.data[table] = b"dose_mg_kg,dead,total\n0,0,10\n10,2,10\n20,5,10\n40,8,10\n80,10,10\n"
        body = {"uploads": [table], "user": USER}
        probe = self.client.post("/services/ld50-fit/run-from-urls", json=body)
        self.assertEqual(probe.status_code, 402, probe.text)
        # A table is not an mzML run, and an mzML run is not a table.
        wrong = self.client.post("/services/gcms-profile/run-from-urls", json=body)
        self.assertEqual(wrong.status_code, 422, wrong.text)
        body["uploads"] = [self.upload]
        self.assertEqual(self.client.post("/services/ld50-fit/run-from-urls", json=body).status_code, 422)

    def test_only_own_uploads(self) -> None:
        theirs = f"invoka-uploads/preview/{OTHER}/{'2' * 32}/x.mzML"
        for uploads, user in (([theirs], USER), ([self.upload], OTHER), (["../secret"], USER),
                              ([f"invoka-uploads/production/{USER}/{'1' * 32}/leaf.mzML"], USER)):
            res = self._run(uploads, user=user)
            self.assertEqual(res.status_code, 422, res.text)
            self.assertIn("uploaded by the signed-in user", res.json()["detail"])

    def test_ai_report_needs_the_web_app(self) -> None:
        res = self.client.post("/reports/0123456789abcdef/ai-report")
        self.assertEqual(res.status_code, 403)


if __name__ == "__main__":
    unittest.main()
