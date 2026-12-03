"""Pay-the-name payments: check an ERC-20 transfer to the service's ENS address.

The client sends USDC to the address in the service's ENS `addr` record, then
gives the transaction hash to the run endpoint. Before running, the API reads
the receipt from the chain and checks token, recipient, amount and (optionally)
payer. Each transaction pays for one run only.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

import httpx

from app.config import Settings

TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
_TX_HASH = re.compile(r"^0x[0-9a-f]{64}$")


class PaymentRequired(Exception):
    """Raised when a paid service is called without a valid payment."""

    def __init__(self, message: str, requirements: dict[str, Any]):
        super().__init__(message)
        self.requirements = requirements


def amount_units(price: str, decimals: int) -> int:
    return int(Decimal(price) * (10**decimals))


def requirements(settings: Settings, price: str, ens_name: str) -> dict[str, Any]:
    """What a client must pay (returned with HTTP 402 and in the manifest)."""
    return {
        "chain_id": settings.chain_id,
        "token": settings.payment_token,
        "symbol": settings.payment_symbol,
        "decimals": settings.payment_decimals,
        "amount": price,
        "amount_units": str(amount_units(price, settings.payment_decimals)),
        "pay_to": settings.payee_address,
        "pay_to_ens": ens_name,
    }


def _topic_address(topic: str) -> str:
    return "0x" + topic[-40:].lower()


def find_transfer(
    receipt: dict[str, Any], token: str, pay_to: str, min_units: int
) -> dict[str, Any] | None:
    """The first transfer of `token` to `pay_to` worth at least `min_units`, if any."""
    if receipt.get("status") != "0x1":
        return None
    for log in receipt.get("logs") or []:
        topics = log.get("topics") or []
        if (
            len(topics) == 3
            and topics[0].lower() == TRANSFER_TOPIC
            and log.get("address", "").lower() == token.lower()
            and _topic_address(topics[2]) == pay_to.lower()
        ):
            value = int(log.get("data") or "0x0", 16)
            if value >= min_units:
                return {"from": _topic_address(topics[1]), "to": pay_to.lower(), "units": value}
    return None


async def fetch_receipt(settings: Settings, tx_hash: str) -> dict[str, Any] | None:
    async with httpx.AsyncClient(timeout=20.0) as client:
        resp = await client.post(
            settings.rpc_url,
            json={"jsonrpc": "2.0", "id": 1, "method": "eth_getTransactionReceipt", "params": [tx_hash]},
        )
        resp.raise_for_status()
        return resp.json().get("result")


def _claim_path(settings: Settings, tx_hash: str):
    return settings.payments_dir / f"{tx_hash}.json"


def claim(settings: Settings, tx_hash: str, payment: dict[str, Any]) -> None:
    """Mark a transaction as used. Fails if it already paid for a run."""
    settings.payments_dir.mkdir(parents=True, exist_ok=True)
    try:
        with open(_claim_path(settings, tx_hash), "x") as fh:
            json.dump(payment, fh)
    except FileExistsError as exc:
        raise PaymentRequired("This payment was already used for another run.", {}) from exc


def release(settings: Settings, tx_hash: str) -> None:
    """Free a claimed payment when the run failed, so the user can retry with it."""
    _claim_path(settings, tx_hash).unlink(missing_ok=True)


async def verify_and_claim(
    settings: Settings,
    *,
    price: str,
    ens_name: str,
    tx_hash: str | None,
    expected_payer: str | None = None,
) -> dict[str, Any]:
    """Check the payment on chain and claim it. Raises PaymentRequired otherwise."""
    reqs = requirements(settings, price, ens_name)
    if not tx_hash:
        raise PaymentRequired(
            f"{ens_name} costs {price} {settings.payment_symbol}. "
            "Send it to pay_to and retry with payment_tx.",
            reqs,
        )
    tx_hash = tx_hash.strip().lower()
    if not _TX_HASH.match(tx_hash):
        raise PaymentRequired("payment_tx is not a transaction hash.", reqs)

    receipt = await fetch_receipt(settings, tx_hash)
    if receipt is None:
        raise PaymentRequired("Payment transaction not found or not mined yet. Retry shortly.", reqs)
    transfer = find_transfer(
        receipt,
        settings.payment_token,
        settings.payee_address,
        amount_units(price, settings.payment_decimals),
    )
    if transfer is None:
        raise PaymentRequired(
            f"Transaction does not pay {price} {settings.payment_symbol} to {settings.payee_address}.",
            reqs,
        )
    if expected_payer and transfer["from"] != expected_payer.lower():
        raise PaymentRequired("Payment was sent from a different wallet than the signed-in one.", reqs)

    payment = {
        "tx": tx_hash,
        "chain_id": settings.chain_id,
        "from": transfer["from"],
        "to": transfer["to"],
        "token": settings.payment_token,
        "amount": str(Decimal(transfer["units"]) / (10**settings.payment_decimals)),
        "symbol": settings.payment_symbol,
        "block": int(receipt.get("blockNumber", "0x0"), 16),
        "verified_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    claim(settings, tx_hash, payment)
    return payment
