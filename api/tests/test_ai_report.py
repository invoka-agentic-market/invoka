"""AI-written reports: not configured -> 503; configured -> written once and stored."""

from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import httpx


class AIReportTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(
            os.environ,
            {"REPORTS_DIR": f"{self.tmp.name}/reports", "PAYEE_ADDRESS": "", "AI_API_KEY": "", "AI_MODEL": ""},
        )
        self.env.start()
        from fastapi.testclient import TestClient

        from app.main import app
        from tests.test_services import _mzml_bytes

        self.client = TestClient(app, base_url="http://localhost")
        res = self.client.post(
            "/services/gcms-profile/run",
            files=[("files", ("s.mzML", _mzml_bytes(), "application/xml"))],
            data={"goal": "Which peaks dominate this extract?"},
        )
        self.assertEqual(res.status_code, 200, res.text)
        self.report = res.json()["report"]

    def tearDown(self) -> None:
        self.env.stop()
        self.tmp.cleanup()

    def test_goal_is_stored(self) -> None:
        self.assertEqual(self.report["params"]["goal"], "Which peaks dominate this extract?")

    def test_not_configured(self) -> None:
        res = self.client.post(f"/reports/{self.report['id']}/ai-report")
        self.assertEqual(res.status_code, 503)
        self.assertEqual(self.client.get(f"/reports/{self.report['id']}/ai-report").status_code, 404)

    def test_written_once(self) -> None:
        reply = httpx.Response(
            200,
            json={"choices": [{"message": {"content": "## Summary\nTwo peaks."}}]},
            request=httpx.Request("POST", "https://ai.example/chat/completions"),
        )
        post = mock.AsyncMock(return_value=reply)
        with mock.patch.dict(os.environ, {"AI_API_KEY": "k", "AI_MODEL": "m"}), mock.patch(
            "httpx.AsyncClient.post", post
        ):
            first = self.client.post(f"/reports/{self.report['id']}/ai-report")
            second = self.client.post(f"/reports/{self.report['id']}/ai-report")
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()["markdown"], "## Summary\nTwo peaks.")
        self.assertEqual(second.json()["sha256"], first.json()["sha256"])
        self.assertEqual(post.await_count, 1)
        sent = post.await_args.kwargs["json"]
        self.assertEqual(sent["model"], "m")
        self.assertIn("Which peaks dominate", sent["messages"][1]["content"])
        listed = self.client.get("/services/gcms-profile/reports").json()
        self.assertEqual(listed["stats"]["runs"], 1)


    def test_busy_provider_is_retried_then_explained(self) -> None:
        req = httpx.Request("POST", "https://ai.example/chat/completions")
        busy = httpx.Response(503, json=[{"error": {"code": 503}}], request=req)
        ok = httpx.Response(200, json={"choices": [{"message": {"content": "## Summary\nOk."}}]}, request=req)
        env = {"AI_API_KEY": "k", "AI_MODEL": "m"}
        with mock.patch.dict(os.environ, env), mock.patch("asyncio.sleep", mock.AsyncMock()):
            with mock.patch("httpx.AsyncClient.post", mock.AsyncMock(side_effect=[busy, ok])):
                res = self.client.post(f"/reports/{self.report['id']}/ai-report")
                self.assertEqual(res.status_code, 200, res.text)

    def test_busy_provider_gives_clear_error(self) -> None:
        req = httpx.Request("POST", "https://ai.example/chat/completions")
        busy = httpx.Response(503, json=[{"error": {"code": 503}}], request=req)
        env = {"AI_API_KEY": "k", "AI_MODEL": "m"}
        with mock.patch.dict(os.environ, env), mock.patch("asyncio.sleep", mock.AsyncMock()):
            post = mock.AsyncMock(return_value=busy)
            with mock.patch("httpx.AsyncClient.post", post):
                res = self.client.post(f"/reports/{self.report['id']}/ai-report")
        self.assertEqual(res.status_code, 502)
        self.assertIn("busy", res.json()["detail"])
        self.assertEqual(post.await_count, 4)


if __name__ == "__main__":
    unittest.main()
