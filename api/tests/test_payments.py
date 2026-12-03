"""Pay-the-name payments: transfer matching and the 402 / pay / run flow."""

from __future__ import annotations

import os
import tempfile
import unittest
from unittest import mock

from app.payments import TRANSFER_TOPIC, amount_units, find_transfer

TOKEN = "0x240b0316df57887dbbe58b586508b19e633a14aa"
PAYEE = "0x1111111111111111111111111111111111111111"
PAYER = "0x2222222222222222222222222222222222222222"


def _pad(addr: str) -> str:
    return "0x" + "0" * 24 + addr[2:]


def receipt(units: int, *, token: str = TOKEN, to: str = PAYEE, status: str = "0x1") -> dict:
    return {
        "status": status,
        "blockNumber": "0x10",
        "logs": [
            {
                "address": token,
                "topics": [TRANSFER_TOPIC, _pad(PAYER), _pad(to)],
                "data": hex(units),
            }
        ],
    }


class TransferMatchingTests(unittest.TestCase):
    def test_amount_units(self) -> None:
        self.assertEqual(amount_units("0.50", 6), 500_000)
        self.assertEqual(amount_units("1.00", 6), 1_000_000)

    def test_find_transfer(self) -> None:
        self.assertEqual(find_transfer(receipt(500_000), TOKEN, PAYEE, 500_000)["from"], PAYER)
        self.assertIsNone(find_transfer(receipt(499_999), TOKEN, PAYEE, 500_000))
        self.assertIsNone(find_transfer(receipt(500_000, token=PAYEE), TOKEN, PAYEE, 500_000))
        self.assertIsNone(find_transfer(receipt(500_000, to=PAYER), TOKEN, PAYEE, 500_000))
        self.assertIsNone(find_transfer(receipt(500_000, status="0x0"), TOKEN, PAYEE, 500_000))


class PaidRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(
            os.environ,
            {
                "PAYEE_ADDRESS": PAYEE,
                "PAYMENTS_DIR": f"{self.tmp.name}/payments",
                "REPORTS_DIR": f"{self.tmp.name}/reports",
            },
        )
        self.env.start()
        from fastapi.testclient import TestClient

        from app.main import app
        from tests.test_services import _mzml_bytes

        self.client = TestClient(app, base_url="http://localhost")
        self.files = [("files", ("s.mzML", _mzml_bytes(), "application/xml"))]

    def tearDown(self) -> None:
        self.env.stop()
        self.tmp.cleanup()

    def _run(self, **form):
        return self.client.post("/services/gcms-profile/run", files=self.files, data=form)

    def test_records_publish_price_and_address(self) -> None:
        records = self.client.get("/ens/records").json()
        profile = next(s for s in records["services"] if s["name"].startswith("gcms-profile."))
        self.assertEqual(profile["address"], PAYEE)
        self.assertEqual(profile["records"]["xyz.invoka.price"], "0.50 USDC")
        self.assertIn("payment_tx", profile["records"]["agent-context"])

    def test_unpaid_run_returns_402(self) -> None:
        res = self._run()
        self.assertEqual(res.status_code, 402)
        self.assertEqual(res.json()["payment"]["amount_units"], "500000")
        self.assertEqual(res.json()["payment"]["pay_to"], PAYEE)

    def test_paid_run_once(self) -> None:
        tx = "0x" + "ab" * 32
        with mock.patch("app.payments.fetch_receipt", mock.AsyncMock(return_value=receipt(500_000))):
            res = self._run(payment_tx=tx, payer=PAYER)
            self.assertEqual(res.status_code, 200, res.text)
            payment = res.json()["report"]["payment"]
            self.assertEqual(payment["tx"], tx)
            self.assertEqual(payment["from"], PAYER)
            self.assertEqual(payment["amount"], "0.5")
            # The same transaction cannot pay twice.
            self.assertEqual(self._run(payment_tx=tx).status_code, 402)

    def test_wrong_payer_or_amount(self) -> None:
        with mock.patch("app.payments.fetch_receipt", mock.AsyncMock(return_value=receipt(500_000))):
            self.assertEqual(self._run(payment_tx="0x" + "cd" * 32, payer=PAYEE).status_code, 402)
        with mock.patch("app.payments.fetch_receipt", mock.AsyncMock(return_value=receipt(100))):
            self.assertEqual(self._run(payment_tx="0x" + "ef" * 32).status_code, 402)


if __name__ == "__main__":
    unittest.main()
