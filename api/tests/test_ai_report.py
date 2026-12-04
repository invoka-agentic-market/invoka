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
            {"REPORTS_DIR": f"{self.tmp.name}/reports", "PAYEE_ADDRESS": "", "AI_API_KEY": "", "AI_MODEL": "",
             "NEBIUS_API_KEY": "", "NEBIUS_MODEL": ""},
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


    def test_choose_deep_reasoning_model(self) -> None:
        path = f"/reports/{self.report['id']}/ai-report"
        req = httpx.Request("POST", "https://nebius.example/chat/completions")
        reply = httpx.Response(
            200, json={"choices": [{"message": {"content": "<think>weighing peaks</think>\n## Summary\nDeep."}}]},
            request=req,
        )
        env = {"AI_API_KEY": "k", "AI_MODEL": "fast", "NEBIUS_API_KEY": "n", "NEBIUS_MODEL": "reasoner",
               "NEBIUS_API_URL": "https://nebius.example"}
        # Deep not configured yet -> 503 and not offered.
        with mock.patch.dict(os.environ, {"AI_API_KEY": "k", "AI_MODEL": "fast"}):
            self.assertEqual(self.client.post(path, params={"mode": "deep"}).status_code, 503)
            self.assertEqual([m["mode"] for m in self.client.get("/ai/models").json()["modes"]], ["standard"])
        self.assertEqual(self.client.post(path, params={"mode": "nope"}).status_code, 400)
        post = mock.AsyncMock(return_value=reply)
        with mock.patch.dict(os.environ, env), mock.patch("httpx.AsyncClient.post", post):
            self.assertEqual(
                self.client.get("/ai/models").json()["modes"],
                [{"mode": "standard", "model": "fast"}, {"mode": "deep", "model": "reasoner"}],
            )
            deep = self.client.post(path, params={"mode": "deep"})
            self.assertEqual(deep.status_code, 200, deep.text)
        body = deep.json()
        self.assertEqual((body["mode"], body["model"], body["markdown"]), ("deep", "reasoner", "## Summary\nDeep."))
        sent = post.await_args
        self.assertEqual(sent.args[0], "https://nebius.example/chat/completions")
        self.assertEqual(sent.kwargs["json"]["model"], "reasoner")
        self.assertEqual(sent.kwargs["headers"]["Authorization"], "Bearer n")
        # Stored per mode: the standard report is separate and still missing.
        self.assertEqual(self.client.get(path, params={"mode": "deep"}).json()["markdown"], "## Summary\nDeep.")
        self.assertEqual(self.client.get(path, params={"mode": "standard"}).status_code, 404)
        self.assertEqual(self.client.get(path).json()["mode"], "deep")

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

    def test_hosted_ai_report_requires_proxy_and_persists_in_blob(self) -> None:
        from types import SimpleNamespace

        from vercel import blob

        stored: dict[str, bytes] = {}

        async def get_blob(path, *, access):
            self.assertEqual(access, "private")
            if path not in stored:
                raise blob.BlobNotFoundError("No stored report")
            return SimpleNamespace(body=stored[path])

        async def put_blob(path, body, *, access, content_type):
            self.assertEqual(access, "private")
            self.assertEqual(content_type, "application/json")
            stored[path] = body

        env = {"VERCEL": "1", "AI_API_KEY": "test", "AI_MODEL": "test-model",
               "INVOKA_INTERNAL_API_SECRET": "test-proxy-token"}
        response = httpx.Response(
            200, json={"choices": [{"message": {"content": "Two expected peaks."}}]},
            request=httpx.Request("POST", "https://ai.example/chat/completions"),
        )
        with mock.patch.dict(os.environ, env), mock.patch.object(blob, "get_blob", get_blob), \
                mock.patch.object(blob, "put_blob", put_blob), \
                mock.patch("httpx.AsyncClient.post", mock.AsyncMock(return_value=response)) as provider:
            run = self.client.post("/services/gcms-profile/run-demo")
            self.assertEqual(run.status_code, 200, run.text)
            report_id = run.json()["report"]["id"]
            path = f"/reports/{report_id}/ai-report"
            self.assertEqual(self.client.post(path).status_code, 403)
            self.assertEqual(self.client.get(path).status_code, 404)
            headers = {"x-invoka-internal-token": env["INVOKA_INTERNAL_API_SECRET"]}
            first = self.client.post(path, headers=headers)
            self.assertEqual(first.status_code, 200, first.text)
            self.assertEqual(first.json(), self.client.get(path).json())
            self.assertEqual(first.json(), self.client.post(path, headers=headers).json())
            self.assertEqual(provider.await_count, 1)


if __name__ == "__main__":
    unittest.main()
