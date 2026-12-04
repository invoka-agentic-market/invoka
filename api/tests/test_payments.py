"""x402 payments: 402 requirements, verify → run → settle, one run per signature."""

from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

import httpx

from app.payments import (
    HEADER_REQUIRED,
    HEADER_RESPONSE,
    PaymentInvalid,
    accepts,
    amount_units,
    check_payload,
    decode_header,
    encode_header,
)

TOKEN = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
PAYEE = "0x1111111111111111111111111111111111111111"
PAYER = "0x2222222222222222222222222222222222222222"
TX = "0x" + "ab" * 32

ENV = {
    "PAYEE_ADDRESS": PAYEE,
    "PAYMENT_NETWORK": "eip155:84532",
    "PAYMENT_TOKEN": TOKEN,
    "PAYMENT_TOKEN_NAME": "USDC",
    "PAYMENT_TOKEN_VERSION": "2",
    "FACILITATOR_URL": "https://facilitator.test",
}


def signed_payload(requirements: dict, *, nonce: str = "0x" + "01" * 32, value: str | None = None, to: str | None = None) -> dict:
    """What a buyer agent sends (signature content is checked by the facilitator, mocked here)."""
    return {
        "x402Version": 2,
        "accepted": requirements,
        "payload": {
            "signature": "0x" + "99" * 65,
            "authorization": {
                "from": PAYER,
                "to": to or requirements["payTo"],
                "value": value or requirements["amount"],
                "validAfter": "0",
                "validBefore": "9999999999",
                "nonce": nonce,
            },
        },
    }


class PayloadTests(unittest.TestCase):
    def setUp(self) -> None:
        with mock.patch.dict(os.environ, ENV):
            from app.config import get_settings

            self.req = accepts(get_settings(), "0.50")

    def test_requirements(self) -> None:
        self.assertEqual(amount_units("0.50", 6), 500_000)
        self.assertEqual(self.req["amount"], "500000")
        self.assertEqual(self.req["network"], "eip155:84532")
        self.assertEqual(self.req["extra"], {"name": "USDC", "version": "2"})

    def test_header_round_trip(self) -> None:
        self.assertEqual(decode_header(encode_header({"a": 1})), {"a": 1})
        with self.assertRaises(PaymentInvalid):
            decode_header("not base64 json")

    def test_check_payload(self) -> None:
        payer, nonce = check_payload(signed_payload(self.req), self.req)
        self.assertEqual(payer, PAYER)
        self.assertEqual(nonce, "0x" + "01" * 32)
        for bad in (
            signed_payload(self.req, value="1"),
            signed_payload(self.req, to=PAYER),
            signed_payload(self.req, nonce="0x12"),
            signed_payload({**self.req, "amount": "1"}),
            {**signed_payload(self.req), "x402Version": 1},
        ):
            with self.assertRaises(PaymentInvalid):
                check_payload(bad, self.req)


class PaidRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(
            os.environ,
            {**ENV, "PAYMENTS_DIR": f"{self.tmp.name}/payments", "REPORTS_DIR": f"{self.tmp.name}/reports"},
        )
        self.env.start()
        from fastapi.testclient import TestClient

        from app.main import app
        from tests.test_services import _mzml_bytes

        self.client = TestClient(app, base_url="http://localhost")
        self.files = [("files", ("s.mzML", _mzml_bytes(), "application/xml"))]
        self.calls: list[str] = []

    def tearDown(self) -> None:
        self.env.stop()
        self.tmp.cleanup()

    def _facilitator(self, *, valid: bool = True, settled: bool = True):
        async def fake(settings, path, payload, requirements):
            self.calls.append(path)
            if path == "verify":
                return {"isValid": valid, "payer": PAYER, **({} if valid else {"invalidReason": "invalid_signature"})}
            return {"success": settled, "payer": PAYER, "transaction": TX if settled else "", "network": "eip155:84532",
                    **({} if settled else {"errorReason": "insufficient_funds"})}

        return mock.patch("app.payments._facilitator", fake)

    def _required(self) -> dict:
        res = self.client.post("/services/gcms-profile/run")
        self.assertEqual(res.status_code, 402)
        return decode_header(res.headers[HEADER_REQUIRED])

    def _run(self, header: str | None, **form):
        headers = {"PAYMENT-SIGNATURE": header} if header else {}
        return self.client.post("/services/gcms-profile/run", files=self.files, data=form, headers=headers)

    def test_records_publish_price_and_x402(self) -> None:
        records = self.client.get("/ens/records").json()
        profile = next(s for s in records["services"] if s["name"].startswith("gcms-profile."))
        self.assertEqual(profile["address"], PAYEE)
        self.assertEqual(profile["records"]["xyz.invoka.price"], "0.50 USDC")
        self.assertIn("x402", profile["records"]["agent-context"])
        self.assertIn('"network":"eip155:84532"', profile["records"]["xyz.invoka.payment"])

    def test_402_without_files(self) -> None:
        required = self._required()
        self.assertEqual(required["x402Version"], 2)
        self.assertEqual(required["accepts"][0]["payTo"], PAYEE)
        self.assertEqual(required["accepts"][0]["amount"], "500000")
        self.assertEqual(required["resource"]["serviceName"], "gcms-profile.invoka.eth")

    def test_paid_run_settles_once(self) -> None:
        header = encode_header(signed_payload(self._required()["accepts"][0]))
        with self._facilitator():
            res = self._run(header, user=PAYEE)
            self.assertEqual(res.status_code, 200, res.text)
            self.assertEqual(self.calls, ["verify", "settle"])
            report = res.json()["report"]
            self.assertEqual(report["payment"]["tx"], TX)
            self.assertEqual(report["payment"]["from"], PAYER)
            self.assertEqual(report["payment"]["amount"], "0.5")
            self.assertEqual(report["user"], PAYEE)
            self.assertEqual(decode_header(res.headers[HEADER_RESPONSE])["transaction"], TX)
            # The same signature cannot pay twice.
            self.assertEqual(self._run(header).status_code, 402)
        mine = self.client.get(f"/users/{PAYEE}/reports").json()["reports"]
        self.assertEqual([r["id"] for r in mine], [report["id"]])

    def test_rejected_payment_does_not_run(self) -> None:
        header = encode_header(signed_payload(self._required()["accepts"][0]))
        with self._facilitator(valid=False):
            res = self._run(header)
        self.assertEqual(res.status_code, 402)
        self.assertIn("invalid_signature", res.json()["detail"])
        self.assertEqual(self.calls, ["verify"])

    def test_failed_settlement_frees_the_signature(self) -> None:
        header = encode_header(signed_payload(self._required()["accepts"][0]))
        with self._facilitator(settled=False):
            self.assertEqual(self._run(header).status_code, 402)
        with self._facilitator():
            self.assertEqual(self._run(header).status_code, 200)

    def test_failed_run_is_not_settled(self) -> None:
        header = encode_header(signed_payload(self._required()["accepts"][0]))
        with self._facilitator(), mock.patch("app.runner.run_service", mock.AsyncMock(side_effect=RuntimeError("boom"))):
            self.assertEqual(self._run(header).status_code, 422)
        self.assertEqual(self.calls, ["verify"])


PRIMARY = "https://facilitator.test"
FALLBACK = "https://fallback.test"
# What x402.org answered on Dec 3, 2026: its only Base Sepolia wallet was out of gas, so verify
# passed but settle failed before anything was sent on chain.
OUT_OF_GAS = {"success": False, "errorReason": "invalid_exact_evm_transaction_failed", "transaction": "",
              "network": "eip155:84532", "payer": PAYER,
              "errorMessage": "insufficient funds for gas * price + value: have 110000000000 want 590000000000"}
SETTLED = {"success": True, "payer": PAYER, "transaction": TX, "network": "eip155:84532"}


class FacilitatorOutageTests(unittest.TestCase):
    """The facilitators are mocked at the HTTP level, so this checks the real call path."""

    setUp, tearDown = PaidRunTests.setUp, PaidRunTests.tearDown
    _required, _run = PaidRunTests._required, PaidRunTests._run

    def _http(self, settle: dict[str, dict | int], verify: dict[str, int] | None = None):
        async def post(client, url, json=None, **_):
            base, path = url.rsplit("/", 1)
            self.calls.append(f"{base} {path}")
            answer = (verify or {}).get(base) if path == "verify" else settle.get(base)
            if isinstance(answer, int):
                return httpx.Response(answer, text="unavailable", request=httpx.Request("POST", url))
            body = answer or {"isValid": True, "payer": PAYER}
            return httpx.Response(200, json=body, request=httpx.Request("POST", url))

        return mock.patch("httpx.AsyncClient.post", post)

    def _paid(self, fallbacks: str, settle: dict, verify: dict | None = None):
        header = encode_header(signed_payload(self._required()["accepts"][0]))
        with mock.patch.dict(os.environ, {"FACILITATOR_FALLBACK_URLS": fallbacks}), self._http(settle, verify):
            return self._run(header)

    def test_settles_through_the_fallback_when_the_facilitator_cannot_send(self) -> None:
        res = self._paid(FALLBACK, {PRIMARY: OUT_OF_GAS, FALLBACK: SETTLED})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(res.json()["report"]["payment"]["tx"], TX)
        self.assertEqual(self.calls, [f"{PRIMARY} verify", f"{PRIMARY} settle", f"{FALLBACK} settle"])

    def test_explains_the_failure_when_no_facilitator_can_settle(self) -> None:
        res = self._paid("", {PRIMARY: OUT_OF_GAS})
        self.assertEqual(res.status_code, 402)
        detail = res.json()["detail"]
        self.assertIn("could not send the USDC transfer", detail)
        self.assertIn("invalid_exact_evm_transaction_failed", detail)

    def test_payer_problems_do_not_try_another_facilitator(self) -> None:
        broke = {**OUT_OF_GAS, "errorReason": "invalid_exact_evm_insufficient_balance", "errorMessage": ""}
        res = self._paid(FALLBACK, {PRIMARY: broke, FALLBACK: SETTLED})
        self.assertEqual(res.status_code, 402)
        self.assertIn("not have enough USDC", res.json()["detail"])
        self.assertEqual(self.calls, [f"{PRIMARY} verify", f"{PRIMARY} settle"])

    def test_uses_the_fallback_when_the_facilitator_is_down(self) -> None:
        res = self._paid(FALLBACK, {PRIMARY: 503, FALLBACK: SETTLED}, verify={PRIMARY: 503})
        self.assertEqual(res.status_code, 200, res.text)
        self.assertEqual(self.calls, [f"{PRIMARY} verify", f"{FALLBACK} verify", f"{PRIMARY} settle", f"{FALLBACK} settle"])


if __name__ == "__main__":
    unittest.main()
