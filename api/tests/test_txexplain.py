"""explain-tx: decoding, sentences, routes, MCP and A2A, on recorded RPC answers (no network)."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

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

from app import a2a, mcp_server  # noqa: E402
from app.config import Settings, get_settings  # noqa: E402
from app.main import app  # noqa: E402
from app.services import RECORD_PREFIX, SERVICES, service_records, summarize  # noqa: E402
from app.txexplain import (  # noqa: E402
    CHAINS,
    abi_decode,
    dns_decode,
    explain_transaction,
    fmt_units,
    normalize_chain,
)

FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "txexplain_base_sepolia.json").read_text())
SWAP = FIXTURES["swap"]["tx"]["hash"]
PAYMENT = FIXTURES["payment"]["tx"]["hash"]
AGENT = "0xa888841a5ef670fe103bd050a6386800daaa8a94"
PAYEE = "0x3bcb88c92f45035b401f592534f766e7aedd3535"
USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e"
WETH = "0x4200000000000000000000000000000000000006"
UNKNOWN = "0x" + "ab" * 32


def _word(n: int) -> str:
    return n.to_bytes(32, "big").hex()


def _abi_string(text: str) -> str:
    raw = text.encode()
    return _word(len(raw)) + raw.ljust((len(raw) + 31) // 32 * 32, b"\0").hex()


class FakeChain:
    """Answers JSON-RPC like the real nodes did for the recorded transactions."""

    def __init__(self, names: dict[str, str] | None = None, down: bool = False):
        self.names = names or {}
        self.down = down
        self.calls: list[tuple[str, str]] = []
        self.base_sepolia = CHAINS["base-sepolia"].default_rpc

    def answer(self, url: str, method: str, params: list) -> object:
        if method in ("eth_getTransactionByHash", "eth_getTransactionReceipt"):
            if url != self.base_sepolia:
                return None
            found = next((f for f in FIXTURES.values() if f["tx"]["hash"] == params[0]), None)
            if not found:
                return None
            return found["tx"] if method == "eth_getTransactionByHash" else found["receipt"]
        if method == "eth_getCode":
            return "0x6080" if params[0] in (USDC, WETH, "0x94cc0aac535ccdb3c01d6787d6413c739ae12bc4",
                                             "0xca11bde05977b3631167028862be2a173976ca11") else "0x"
        if method == "eth_call":
            to, data = params[0]["to"], params[0]["data"]
            if data.startswith("0x5d78a217"):  # Universal Resolver reverse(bytes,uint256)
                addr = "0x" + data[10 + 64 * 3: 10 + 64 * 3 + 40]
                name = self.names.get(addr)
                if not name:
                    raise LookupError("execution reverted")
                return "0x" + _word(96) + _word(0) + _word(0) + _abi_string(name)
            tokens = {USDC: ("USDC", 6), WETH: ("WETH", 18)}
            if to in tokens and data == "0x95d89b41":
                return "0x" + _word(32) + _abi_string(tokens[to][0])
            if to in tokens and data == "0x313ce567":
                return "0x" + _word(tokens[to][1])
            raise LookupError("execution reverted")
        raise AssertionError(f"unexpected RPC {method}")

    async def post(self, client, url, json=None, timeout=None, **kwargs):  # noqa: A002
        self.calls.append((url, json["method"]))
        request = httpx.Request("POST", url)
        if self.down:
            raise httpx.ConnectError("down", request=request)
        try:
            result = self.answer(url, json["method"], json["params"])
        except LookupError as exc:
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": {"code": 3, "message": str(exc)}},
                                  request=request)
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": result}, request=request)


def _patched(chain: FakeChain, lookup: dict | None = None):
    async def post(client, url, json=None, timeout=None, **kwargs):  # noqa: A002
        return await chain.post(client, url, json=json, timeout=timeout)

    async def get(client, url, params=None, timeout=None, **kwargs):
        request = httpx.Request("GET", url)
        if lookup is None:
            raise httpx.ConnectError("no network in tests", request=request)
        return httpx.Response(200, json=lookup, request=request)

    return mock.patch.multiple(httpx.AsyncClient, post=post, get=get)


def _settings(**kw) -> Settings:
    return Settings(buyer_agent_address=AGENT, ens_parent_name="invoka.eth", tx_ai_summary=False, **kw)


class DecodingTests(unittest.TestCase):
    def test_abi_decode_nested_dynamic(self) -> None:
        # aggregate3((address,bool,bytes)[]) with one call.
        inner = bytes.fromhex("a9059cbb" + "00" * 64)
        data = (
            _word(32) + _word(1) + _word(32)  # offset to array, length 1, offset to tuple 0
            + "00" * 12 + USDC[2:] + _word(1) + _word(96)  # address, bool, offset to bytes
            + _word(len(inner)) + inner.ljust(96, b"\0").hex()
        )
        (calls,) = abi_decode(["(address,bool,bytes)[]"], bytes.fromhex(data))
        self.assertEqual(calls, [[USDC, True, "0x" + inner.hex()]])

    def test_abi_decode_rejects_short_data(self) -> None:
        with self.assertRaises(ValueError):
            abi_decode(["address", "uint256"], bytes(32))

    def test_helpers(self) -> None:
        self.assertEqual(fmt_units(500000, 6), "0.5")
        self.assertEqual(fmt_units(1, 18, 8), "<0.00000001")
        self.assertEqual(fmt_units(1234567 * 10**6, 6), "1,234,567")
        self.assertEqual(dns_decode("0x09636f6e63696572676506696e766f6b610365746800"), "concierge.invoka.eth")
        self.assertEqual(normalize_chain("Base Sepolia"), "base-sepolia")
        self.assertEqual(normalize_chain("8453"), "base")
        self.assertIsNone(normalize_chain(""))
        with self.assertRaises(ValueError):
            normalize_chain("solana")


class ExplainTests(unittest.TestCase):
    def run_explain(self, tx_hash: str, chain: str | None = "base-sepolia", fake: FakeChain | None = None,
                    lookup: dict | None = None, **settings) -> dict:
        fake = fake or FakeChain()
        with _patched(fake, lookup), mock.patch("asyncio.sleep", mock.AsyncMock()):
            return asyncio.run(explain_transaction(_settings(**settings), tx_hash, chain))["results"]

    def test_uniswap_swap(self) -> None:
        r = self.run_explain(SWAP)
        self.assertEqual(
            r["headline"],
            "concierge.invoka.eth swapped 0.00012349 ETH for 0.5 USDC on Uniswap (Base Sepolia).",
        )
        self.assertEqual(r["transaction"]["status"], "success")
        self.assertEqual(r["transaction"]["explorer_url"], f"https://sepolia.basescan.org/tx/{SWAP}")
        self.assertEqual(r["transaction"]["from"]["role"], "Invoka buyer agent")
        self.assertTrue(r["transaction"]["to"]["is_contract"])
        self.assertEqual(r["call"]["name"], "multicall")
        inner = r["call"]["inner_calls"]
        self.assertEqual([c["name"] for c in inner], ["exactOutputSingle", "refundETH"])
        self.assertIn("Buy exactly 0.5 USDC", inner[0]["description"])
        self.assertIn("(including the L1 data fee)", " ".join(r["explanation"]))
        self.assertEqual([t["amount"] for t in r["transfers"]], ["0.5 USDC", "0.00012349 WETH"])
        self.assertNotIn("_values", json.dumps(r))

    def test_x402_payment_through_multicall3(self) -> None:
        fake = FakeChain(names={PAYEE: "gcms-profile.invoka.eth"})
        r = self.run_explain(PAYMENT, fake=fake)
        # The payee's ENS primary name replaces its address.
        self.assertTrue(
            r["headline"].startswith("concierge.invoka.eth paid 0.5 USDC to gcms-profile.invoka.eth on Base Sepolia"),
            r["headline"],
        )
        self.assertEqual(r["transfers"][0]["to"]["address"], PAYEE)
        self.assertIn("with a signed authorization (EIP-3009", r["headline"])
        self.assertEqual(r["call"]["name"], "aggregate3")
        self.assertEqual(r["call"]["inner_calls"][0]["name"], "transferWithAuthorization")
        self.assertIn("AuthorizationUsed", [e["name"] for e in r["events"]])

    def test_finds_the_chain_when_not_given(self) -> None:
        r = self.run_explain(SWAP, chain=None)
        self.assertEqual(r["transaction"]["chain"], "base-sepolia")

    def test_unknown_hash(self) -> None:
        with self.assertRaisesRegex(ValueError, "was not found on Base Sepolia, Sepolia, Base or Ethereum"):
            self.run_explain(UNKNOWN, chain=None)

    def test_bad_hash(self) -> None:
        with self.assertRaisesRegex(ValueError, "64 hex"):
            self.run_explain("0x1234")

    def test_rpc_down(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "Could not reach the RPC"):
            self.run_explain(SWAP, fake=FakeChain(down=True))

    def test_rpc_override(self) -> None:
        fake = FakeChain()
        fake.base_sepolia = "https://rpc.example.org"
        r = self.run_explain(SWAP, fake=fake, tx_rpc_urls={"base-sepolia": "https://rpc.example.org"})
        self.assertEqual(r["transaction"]["chain"], "base-sepolia")
        self.assertIn("https://rpc.example.org", {u for u, _ in fake.calls})

    def test_unknown_selector_uses_lookup_or_says_so(self) -> None:
        fixture = json.loads(json.dumps(FIXTURES["swap"]))
        fixture["tx"]["input"] = "0xdeadbeef" + _word(7)
        fixture["tx"]["hash"] = UNKNOWN
        fixture["receipt"]["logs"] = []
        with mock.patch.dict(FIXTURES, {"odd": fixture}):
            found = {"ok": True, "result": {"function": {"0xdeadbeef": [{"name": "poke(uint256)"}]}}}
            r = self.run_explain(UNKNOWN, lookup=found)
            self.assertEqual(r["call"]["signature"], "poke(uint256)")
            self.assertEqual(r["call"]["args"][0]["value"], 7)
            self.assertIn("not verified", r["call"]["description"])
            r = self.run_explain(UNKNOWN)  # lookup unreachable
            self.assertIsNone(r["call"]["name"])
            self.assertTrue(r["warnings"])
            r = self.run_explain(UNKNOWN, tx_signature_lookup=False)
            self.assertEqual(r["warnings"], [])


class ServiceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        # No lifespan: the MCP session manager runs once per process (test_services owns it).
        cls.client = TestClient(app, base_url="http://localhost")

    def post(self, path: str, body: dict, **kw):
        with _patched(FakeChain()), mock.patch("asyncio.sleep", mock.AsyncMock()):
            return self.client.post(path, json=body, **kw)

    def test_manifest_and_ens_records(self) -> None:
        manifest = self.client.get("/services/explain-tx").json()
        self.assertEqual(manifest["kind"], "txexplain")
        self.assertEqual(manifest["input"]["mode"], "text")
        self.assertEqual(set(manifest["input"]["fields"]), {"tx_hash", "chain"})
        self.assertTrue(manifest["endpoints"]["run"].endswith("/services/explain-tx/run-input"))
        self.assertNotIn("run_from_urls", manifest["endpoints"])
        records = service_records(SERVICES["explain-tx"], get_settings())
        compact = json.loads(records[f"{RECORD_PREFIX}.service"])
        self.assertEqual(compact["input"], "text")
        self.assertEqual(compact["fields"], "tx_hash,chain?")
        self.assertIn("input={...}", records["agent-context"])
        names = [s["name"] for s in self.client.get("/ens/records").json()["services"]]
        self.assertIn("explain-tx.invoka.eth", names)

    def test_run_input(self) -> None:
        res = self.post("/services/explain-tx/run-input",
                        {"input": {"tx_hash": SWAP.upper().replace("0X", "0x"), "chain": "Base Sepolia"}})
        self.assertEqual(res.status_code, 200, res.text)
        report = res.json()["report"]
        self.assertEqual(report["label"], "explain-tx")
        self.assertEqual(report["service"], "explain-tx.invoka.eth")
        self.assertEqual(report["params"]["input"], {"tx_hash": SWAP, "chain": "base-sepolia"})
        self.assertEqual(report["inputs"][0]["value"], SWAP)
        self.assertIn("swapped", report["summary"]["headline"])
        self.assertIsNone(res.json()["result"]["results"]["ai_summary"])  # AI not configured

    def test_bad_input_is_422(self) -> None:
        res = self.post("/services/explain-tx/run-input", {"input": {"tx_hash": "nope"}})
        self.assertEqual(res.status_code, 422)
        res = self.post("/services/explain-tx/run-input", {"input": {"tx_hash": UNKNOWN}})
        self.assertEqual(res.status_code, 422)
        self.assertIn("was not found", res.json()["detail"])
        res = self.post("/services/explain-tx/run-input", {"input": {"tx_hash": SWAP, "color": "red"}})
        self.assertEqual(res.status_code, 422)

    def test_file_routes_refuse_text_service(self) -> None:
        self.assertEqual(self.client.post("/services/explain-tx/run").status_code, 400)
        res = self.client.post("/services/explain-tx/run-from-urls", json={"file_urls": ["https://x.org/a.mzML"]})
        self.assertEqual(res.status_code, 400)
        self.assertIn("run-input", res.json()["detail"])
        self.assertEqual(self.client.post("/services/gcms-profile/run-input", json={"input": {}}).status_code, 400)

    def test_paid_run_input_asks_for_payment_first(self) -> None:
        with mock.patch.dict(os.environ, {"PAYEE_ADDRESS": "0x" + "11" * 20}):
            res = self.client.post("/services/explain-tx/run-input", json={})
        self.assertEqual(res.status_code, 402)
        self.assertIn("PAYMENT-REQUIRED", res.headers)
        self.assertEqual(res.json()["accepts"][0]["amount"], "50000")  # 0.05 USDC

    def test_ai_summary_on_top_and_failure_keeps_explanation(self) -> None:
        from app.ai_report import AIReportError

        env = {"AI_API_KEY": "k", "AI_MODEL": "m"}
        with mock.patch.dict(os.environ, env), mock.patch(
            "app.services.short_ai_summary", mock.AsyncMock(return_value=("m", "The agent bought USDC."))
        ):
            res = self.post("/services/explain-tx/run-input", {"input": {"tx_hash": SWAP}})
        self.assertEqual(res.json()["result"]["results"]["ai_summary"], {"model": "m", "text": "The agent bought USDC."})
        self.assertEqual(res.json()["report"]["summary"]["ai_summary"], "The agent bought USDC.")
        with mock.patch.dict(os.environ, env), mock.patch(
            "app.services.short_ai_summary", mock.AsyncMock(side_effect=AIReportError("busy"))
        ):
            res = self.post("/services/explain-tx/run-input", {"input": {"tx_hash": SWAP}})
        self.assertEqual(res.status_code, 200)
        ai = res.json()["result"]["results"]["ai_summary"]
        self.assertIsNone(ai["text"])
        self.assertIn("complete without it", ai["error"])
        self.assertIn("swapped", res.json()["report"]["summary"]["headline"])

    def test_mcp_run_service_with_input(self) -> None:
        with _patched(FakeChain()), mock.patch("asyncio.sleep", mock.AsyncMock()):
            report = asyncio.run(mcp_server.run_service("explain-tx.invoka.eth", input={"tx_hash": PAYMENT}))
        self.assertEqual(report["label"], "explain-tx")
        self.assertIn("paid 0.5 USDC", report["summary"]["headline"])

    def test_a2a_text_message(self) -> None:
        card = self.client.get("/services/explain-tx/.well-known/agent-card.json").json()
        self.assertIn("transactions", card["skills"][0]["tags"])
        msg = {"jsonrpc": "2.0", "id": 1, "method": "SendMessage", "params": {"message": {
            "messageId": "m1", "role": "ROLE_USER", "parts": [{"text": f"Explain {SWAP} on base sepolia please"}]}}}
        with _patched(FakeChain()), mock.patch("asyncio.sleep", mock.AsyncMock()):
            out = asyncio.run(a2a.handle(SERVICES["explain-tx"], get_settings(), msg, "1.0"))
        task = out["result"]["task"]
        self.assertEqual(task["status"]["state"], "TASK_STATE_COMPLETED", task)
        report = task["artifacts"][0]["parts"][0]["data"]
        self.assertEqual(report["params"]["input"]["chain"], "base-sepolia")
        quote = {"jsonrpc": "2.0", "id": 2, "method": "SendMessage", "params": {"message": {
            "messageId": "m2", "role": "ROLE_USER", "parts": [{"text": "What does it cost?"}]}}}
        out = asyncio.run(a2a.handle(SERVICES["explain-tx"], get_settings(), quote, "1.0"))
        self.assertIn("tx_hash", out["result"]["message"]["parts"][1]["data"]["input"]["fields"])

    def test_summary_shape(self) -> None:
        summary = summarize({"results": {"kind": "tx_explanation", "headline": "h", "transaction": {"chain": "base"}}})
        self.assertEqual(summary["headline"], "h")
        self.assertEqual(summary["chain"], "base")


if __name__ == "__main__":
    unittest.main()
