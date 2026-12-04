"""A2A: agent cards, quotes, x402-paid runs over JSON-RPC (1.0 and 0.3 shapes), errors."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from tests.test_services import _mzml_bytes  # noqa: I001 (sets the test environment first)
from tests.test_payments import ENV, PAYEE, PAYER, TX, signed_payload

FILE = "https://files.example/run1.mzML"


class A2ATests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(
            os.environ,
            {**ENV, "PAYMENTS_DIR": f"{self.tmp.name}/payments", "REPORTS_DIR": f"{self.tmp.name}/reports"},
        )
        self.env.start()
        from fastapi.testclient import TestClient

        from app.main import app

        self.client = TestClient(app, base_url="http://localhost")
        self.calls: list[str] = []
        self.mzml = _mzml_bytes()

    def tearDown(self) -> None:
        self.env.stop()
        self.tmp.cleanup()

    # -- helpers

    def _rpc(self, method: str, params: dict, label: str = "gcms-profile", headers: dict | None = None) -> dict:
        res = self.client.post(
            f"/services/{label}/a2a",
            json={"jsonrpc": "2.0", "id": 7, "method": method, "params": params},
            headers=headers or {},
        )
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()
        self.assertEqual(body["id"], 7)
        return body

    def _send(self, parts: list, *, task_id: str | None = None, metadata: dict | None = None, label: str = "gcms-profile") -> dict:
        message = {"messageId": "m1", "role": "ROLE_USER", "parts": parts}
        if task_id:
            message["taskId"] = task_id
        if metadata:
            message["metadata"] = metadata
        return self._rpc("SendMessage", {"message": message}, label)

    def _facilitator(self, *, valid: bool = True):
        async def fake(settings, path, payload, requirements):
            self.calls.append(path)
            if path == "verify":
                return {"isValid": valid, "payer": PAYER, **({} if valid else {"invalidReason": "invalid_signature"})}
            return {"success": True, "payer": PAYER, "transaction": TX, "network": "eip155:84532"}

        return mock.patch("app.payments._facilitator", fake)

    def _downloads(self):
        async def fake(client, url, path: Path, max_bytes: int) -> None:
            path.write_bytes(self.mzml)

        return mock.patch("app.runner.download_file", fake)

    # -- tests

    def test_agent_card(self) -> None:
        card = self.client.get("/services/gcms-profile/.well-known/agent-card.json").json()
        endpoint = "https://api.example.org/services/gcms-profile/a2a"
        self.assertEqual(card["name"], "gcms-profile.invoka.eth")
        self.assertEqual(
            card["supportedInterfaces"],
            [
                {"url": endpoint, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"},
                {"url": endpoint, "protocolBinding": "JSONRPC", "protocolVersion": "0.3"},
            ],
        )
        self.assertEqual([s["id"] for s in card["skills"]], ["gcms-profile", "sample"])
        for key in ("description", "version", "capabilities", "defaultInputModes", "defaultOutputModes"):
            self.assertIn(key, card)
        self.assertTrue(all(s["tags"] for s in card["skills"]))
        self.assertEqual(card["capabilities"]["extensions"][0]["uri"], "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2")
        self.assertEqual((card["url"], card["protocolVersion"]), (endpoint, "0.3.0"))  # A2A 0.3 clients
        compare = self.client.get("/services/gcms-compare/.well-known/agent-card.json").json()
        self.assertEqual([s["id"] for s in compare["skills"]], ["gcms-compare"])
        self.assertEqual(self.client.get("/services/nope/.well-known/agent-card.json").status_code, 404)

    def test_records_point_to_the_card(self) -> None:
        records = self.client.get("/ens/records").json()
        for service in records["services"]:
            label = service["name"].split(".")[0]
            self.assertEqual(
                service["records"]["agent-endpoint[a2a]"],
                f"https://api.example.org/services/{label}/.well-known/agent-card.json",
            )

    def test_quote_without_files(self) -> None:
        result = self._send([{"text": "What does a run cost?"}], label="gcms-compare")["result"]
        message = result["message"]
        self.assertEqual(message["role"], "ROLE_AGENT")
        quote = message["parts"][1]["data"]
        self.assertEqual(quote["price"], "1.00 USDC")
        self.assertEqual(quote["payment"]["accepts"][0]["payTo"], PAYEE)
        self.assertEqual(quote["input"]["file_urls"]["min"], 2)

    def test_paid_run(self) -> None:
        task = self._send([{"data": {"file_urls": [FILE]}, "mediaType": "application/json"}])["result"]["task"]
        self.assertEqual(task["status"]["state"], "TASK_STATE_INPUT_REQUIRED")
        meta = task["status"]["message"]["metadata"]
        self.assertEqual(meta["x402.payment.status"], "payment-required")
        accepted = meta["x402.payment.required"]["accepts"][0]
        self.assertEqual((accepted["amount"], accepted["payTo"]), ("500000", PAYEE))

        payment = {"x402.payment.status": "payment-submitted", "x402.payment.payload": signed_payload(accepted)}
        with self._facilitator(), self._downloads():
            done = self._send([{"text": "Here is the payment."}], task_id=task["id"], metadata=payment)["result"]["task"]
            self.assertEqual(self.calls, ["verify", "settle"])
            self.assertEqual(done["id"], task["id"])
            self.assertEqual(done["status"]["state"], "TASK_STATE_COMPLETED")
            receipt = done["status"]["message"]["metadata"]["x402.payment.receipts"][0]
            self.assertEqual((receipt["transaction"], receipt["payer"]), (TX, PAYER))
            report = done["artifacts"][0]["parts"][0]["data"]
            self.assertEqual(report["payment"]["tx"], TX)
            self.assertEqual(report["inputs"][0]["name"], "run1.mzML")

            again = self._rpc("GetTask", {"id": task["id"]})["result"]
            self.assertEqual(again["status"]["state"], "TASK_STATE_COMPLETED")
            # The same signed payment cannot pay for a second task.
            second = self._send([{"url": FILE}])["result"]["task"]
            failed = self._send([], task_id=second["id"], metadata=payment)["result"]["task"]
        self.assertEqual(failed["status"]["state"], "TASK_STATE_INPUT_REQUIRED")
        self.assertEqual(failed["status"]["message"]["metadata"]["x402.payment.status"], "payment-failed")
        self.assertEqual(self.calls, ["verify", "settle"])

    def test_rejected_payment_does_not_run(self) -> None:
        task = self._send([{"text": f"Profile this run: {FILE}"}])["result"]["task"]
        accepted = task["status"]["message"]["metadata"]["x402.payment.required"]["accepts"][0]
        payment = {"x402.payment.status": "payment-submitted", "x402.payment.payload": signed_payload(accepted)}
        with self._facilitator(valid=False), mock.patch("app.runner.run_service") as run:
            failed = self._send([], task_id=task["id"], metadata=payment)["result"]["task"]
        run.assert_not_called()
        meta = failed["status"]["message"]["metadata"]
        self.assertEqual((meta["x402.payment.status"], meta["x402.payment.error"]), ("payment-failed", "INVALID_PAYMENT"))
        self.assertIn("accepts", meta["x402.payment.required"])

    def test_a2a_0_3_shapes(self) -> None:
        message = {"kind": "message", "messageId": "m1", "role": "user",
                   "parts": [{"kind": "file", "file": {"uri": FILE}}]}
        task = self._rpc("message/send", {"message": message})["result"]
        self.assertEqual((task["kind"], task["status"]["state"]), ("task", "input-required"))
        self.assertEqual(task["status"]["message"]["parts"][0]["kind"], "text")
        canceled = self._rpc("tasks/cancel", {"id": task["id"]})["result"]
        self.assertEqual(canceled["status"]["state"], "canceled")

    def test_wrong_file_count_is_rejected(self) -> None:
        task = self._send([{"url": FILE}], label="gcms-compare")["result"]["task"]
        self.assertEqual(task["status"]["state"], "TASK_STATE_REJECTED")
        self.assertIn("2", task["status"]["message"]["parts"][0]["text"])

    def test_bundled_sample_is_free(self) -> None:
        bundle = {"report": {"id": "demo", "payment": None}, "result": {}}
        with mock.patch("app.a2a.run_demo", mock.AsyncMock(return_value=bundle)):
            task = self._send([{"text": "sample"}])["result"]["task"]
        self.assertEqual(task["status"]["state"], "TASK_STATE_COMPLETED")
        self.assertEqual(task["artifacts"][0]["parts"][0]["data"]["id"], "demo")

    def test_errors(self) -> None:
        self.assertEqual(self._rpc("Nope", {})["error"]["code"], -32601)
        self.assertEqual(self._rpc("GetTask", {"id": "missing"})["error"]["code"], -32001)
        self.assertEqual(self._rpc("SendStreamingMessage", {})["error"]["code"], -32004)
        self.assertEqual(self._rpc("SendMessage", {})["error"]["code"], -32602)
        version = self._rpc("SendMessage", {}, headers={"A2A-Version": "2.0"})["error"]
        self.assertEqual((version["code"], version["data"]["supportedVersions"]), (-32009, ["1.0", "0.3"]))
        forged = self._send([], task_id="inv1.e30", metadata={"x402.payment.status": "payment-submitted"})
        self.assertEqual(forged["error"]["code"], -32001)
        res = self.client.post("/services/gcms-profile/a2a", content=b"{not json", headers={"content-type": "application/json"})
        self.assertEqual(res.json()["error"]["code"], -32700)


if __name__ == "__main__":
    unittest.main()
