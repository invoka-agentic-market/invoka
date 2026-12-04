"""x402 payments (protocol v2, "exact" scheme on EVM).

A paid service answers an unpaid call with HTTP 402 and a `PAYMENT-REQUIRED`
header (base64 JSON) that says what to pay: amount, token, network and the
service's ENS address. The calling agent signs an EIP-3009 authorization (no gas,
no wallet pop-up) and retries with a `PAYMENT-SIGNATURE` header.

The service then:
1. checks the signed payment matches what it asked for, and claims its nonce
   so the same signature cannot pay for two runs at once;
2. asks the x402 facilitator to verify it;
3. runs the analysis;
4. asks the facilitator to settle it on chain, and only then returns the result
   with a `PAYMENT-RESPONSE` header. If the run fails, nothing is settled.
"""

from __future__ import annotations

import base64
import json
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

import httpx

from app import blobstore
from app.config import Settings

X402_VERSION = 2
HEADER_REQUIRED = "PAYMENT-REQUIRED"
HEADER_SIGNATURE = "PAYMENT-SIGNATURE"
HEADER_RESPONSE = "PAYMENT-RESPONSE"
_NONCE = re.compile(r"^0x[0-9a-f]{64}$")
log = logging.getLogger("invoka.payments")


class PaymentRequired(Exception):
    """Raised when a paid service is called without a valid payment (HTTP 402)."""

    def __init__(self, message: str, required: dict[str, Any] | None = None):
        super().__init__(message)
        self.required = required or {}


class PaymentInvalid(Exception):
    """The PAYMENT-SIGNATURE header cannot be read (HTTP 400)."""


def amount_units(price: str, decimals: int) -> int:
    return int(Decimal(price) * (10**decimals))


def encode_header(data: dict[str, Any]) -> str:
    return base64.b64encode(json.dumps(data, separators=(",", ":")).encode()).decode()


def decode_header(value: str) -> dict[str, Any]:
    try:
        data = json.loads(base64.b64decode(value.strip(), validate=False))
    except (ValueError, TypeError) as exc:
        raise PaymentInvalid("PAYMENT-SIGNATURE is not base64-encoded JSON.") from exc
    if not isinstance(data, dict):
        raise PaymentInvalid("PAYMENT-SIGNATURE must be a JSON object.")
    return data


def accepts(settings: Settings, price: str) -> dict[str, Any]:
    """The one payment option a service accepts (x402 PaymentRequirements)."""
    return {
        "scheme": "exact",
        "network": settings.payment_network,
        "amount": str(amount_units(price, settings.payment_decimals)),
        "asset": settings.payment_token,
        "payTo": settings.payee_address,
        "maxTimeoutSeconds": 300,
        "extra": {"name": settings.payment_token_name, "version": settings.payment_token_version},
    }


def payment_required(
    settings: Settings, *, price: str, ens_name: str, url: str, description: str, error: str | None = None
) -> dict[str, Any]:
    """The x402 PaymentRequired object (sent base64-encoded in PAYMENT-REQUIRED)."""
    body: dict[str, Any] = {
        "x402Version": X402_VERSION,
        "resource": {
            "url": url,
            "description": description,
            "mimeType": "application/json",
            "serviceName": ens_name,
        },
        "accepts": [accepts(settings, price)],
    }
    if error:
        body["error"] = error
    return body


@dataclass
class PendingPayment:
    """A verified payment that is not settled yet."""

    payload: dict[str, Any]
    requirements: dict[str, Any]
    payer: str
    nonce: str


def check_payload(payload: dict[str, Any], requirements: dict[str, Any]) -> tuple[str, str]:
    """Check the signed payment matches what we asked for. Returns (payer, nonce)."""
    if payload.get("x402Version") != X402_VERSION:
        raise PaymentInvalid(f"Only x402 version {X402_VERSION} is supported.")
    accepted = payload.get("accepted") or {}
    for key in ("scheme", "network", "asset", "payTo", "amount"):
        if str(accepted.get(key, "")).lower() != str(requirements[key]).lower():
            raise PaymentInvalid(f"The payment does not match this service ({key}).")
    auth = (payload.get("payload") or {}).get("authorization") or {}
    if str(auth.get("to", "")).lower() != requirements["payTo"].lower():
        raise PaymentInvalid("The authorization pays a different address.")
    try:
        if int(auth.get("value", 0)) < int(requirements["amount"]):
            raise PaymentInvalid("The authorization is for less than the price.")
    except (TypeError, ValueError) as exc:
        raise PaymentInvalid("The authorization value is not a number.") from exc
    nonce = str(auth.get("nonce", "")).lower()
    if not _NONCE.match(nonce):
        raise PaymentInvalid("The authorization nonce is not a 32-byte hex value.")
    return str(auth.get("from", "")).lower(), nonce


# Settlement failures caused by the facilitator itself, before anything was sent on chain (for
# example its wallet has no gas). The signed authorization is still good, so another facilitator
# can settle it; the EIP-3009 nonce makes paying twice impossible.
_FACILITATOR_SIDE = {"invalid_exact_evm_transaction_failed", "unexpected_settle_error"}

# Plain-language reasons for the facilitator's error codes.
_REASONS = {
    "invalid_exact_evm_transaction_failed": "the x402 facilitator could not send the USDC transfer on chain "
    "(for example, its own wallet is out of gas)",
    "unexpected_settle_error": "the x402 facilitator had an internal error",
    "invalid_exact_evm_payload_authorization_valid_before": "the payment authorization expired before the run finished",
    "invalid_exact_evm_nonce_already_used": "this payment authorization was already used",
    "invalid_exact_evm_insufficient_balance": "the buyer agent does not have enough USDC",
    "invalid_exact_evm_signature": "the payment signature is not valid for this token",
}


def explain(code: str) -> str:
    """A facilitator error code in plain language, keeping the code for debugging."""
    reason = _REASONS.get(code)
    return f"{reason} ({code})" if reason else code


def _facilitator_urls(settings: Settings) -> list[str]:
    return list(dict.fromkeys(u for u in (settings.facilitator_url, *settings.facilitator_fallback_urls) if u))


async def _post(url: str, body: dict[str, Any]) -> dict[str, Any] | None:
    """One facilitator call. None when that facilitator is unreachable or broken."""
    try:
        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            resp = await client.post(url, json=body)
        data = resp.json()
    except (httpx.HTTPError, ValueError) as exc:
        log.warning("x402 facilitator %s unreachable: %s", url, exc)
        return None
    if resp.status_code >= 500 or not isinstance(data, dict) or not data:
        log.warning("x402 facilitator %s answered HTTP %s", url, resp.status_code)
        return None
    return data


async def _facilitator(settings: Settings, path: str, payload: dict[str, Any], requirements: dict[str, Any]) -> dict[str, Any]:
    """Ask the facilitators in order. Move on when one is down, or cannot send a settlement."""
    body = {"x402Version": X402_VERSION, "paymentPayload": payload, "paymentRequirements": requirements}
    answer: dict[str, Any] | None = None
    for base in _facilitator_urls(settings):
        data = await _post(f"{base}/{path}", body)
        if data is None:
            continue
        answer = data
        failed_here = (
            path == "settle"
            and not data.get("success")
            and data.get("errorReason") in _FACILITATOR_SIDE
            and not data.get("transaction")
        )
        if not failed_here:
            return data
        log.warning("x402 facilitator %s could not settle: %s %s", base, data.get("errorReason"),
                    str(data.get("errorMessage") or "")[:300])
    if answer is None:
        raise PaymentRequired("The x402 facilitator is unavailable. Try again shortly.")
    return answer


def _claim_path(settings: Settings, nonce: str):
    return settings.payments_dir / f"{nonce}.json"


def _claim_key(settings: Settings, nonce: str) -> str:
    return blobstore.key(settings, "payments", f"{nonce}.json")


async def claim(settings: Settings, nonce: str, record: dict[str, Any]) -> None:
    """Mark a payment nonce as in use. Fails if it already paid (or is paying) for a run."""
    if settings.hosted_demo:
        if not await blobstore.put_json(_claim_key(settings, nonce), record, overwrite=False):
            raise PaymentInvalid("This payment was already used for another run.")
        return
    settings.payments_dir.mkdir(parents=True, exist_ok=True)
    try:
        with open(_claim_path(settings, nonce), "x") as fh:
            json.dump(record, fh)
    except FileExistsError as exc:
        raise PaymentInvalid("This payment was already used for another run.") from exc


async def release(settings: Settings, nonce: str) -> None:
    """Free a claimed nonce when the run failed (nothing was settled)."""
    if settings.hosted_demo:
        await blobstore.delete(_claim_key(settings, nonce))
        return
    _claim_path(settings, nonce).unlink(missing_ok=True)


async def verify(
    settings: Settings, header: str | None, *, price: str, ens_name: str, url: str, description: str
) -> PendingPayment:
    """Check and claim the payment in a PAYMENT-SIGNATURE header. Raises PaymentRequired."""

    def required(error: str | None = None) -> dict[str, Any]:
        return payment_required(settings, price=price, ens_name=ens_name, url=url, description=description, error=error)

    if not header:
        raise PaymentRequired(
            f"{ens_name} costs {price} {settings.payment_symbol} (x402). "
            f"Retry with a {HEADER_SIGNATURE} header.",
            required(),
        )
    requirements = accepts(settings, price)
    try:
        payload = decode_header(header)
        payer, nonce = check_payload(payload, requirements)
    except PaymentInvalid as exc:
        raise PaymentRequired(str(exc), required(str(exc))) from exc

    try:
        await claim(settings, nonce, {"payer": payer, "claimed_at": _now(), "service": ens_name})
    except PaymentInvalid as exc:
        raise PaymentRequired(str(exc), required(str(exc))) from exc
    try:
        result = await _facilitator(settings, "verify", payload, requirements)
        if not result.get("isValid"):
            reason = result.get("invalidReason") or "invalid payment"
            raise PaymentRequired(f"Payment rejected by the facilitator: {reason}.", required(reason))
    except Exception:
        await release(settings, nonce)
        raise
    return PendingPayment(payload, requirements, str(result.get("payer") or payer).lower(), nonce)


async def settle(settings: Settings, pending: PendingPayment, *, ens_name: str) -> dict[str, Any]:
    """Settle a verified payment on chain. Returns the payment record for the report."""
    try:
        result = await _facilitator(settings, "settle", pending.payload, pending.requirements)
    except Exception:
        await release(settings, pending.nonce)
        raise
    if not result.get("success"):
        await release(settings, pending.nonce)
        reason = result.get("errorReason") or "settlement failed"
        log.warning("x402 settle failed for nonce %s: %s %s", pending.nonce, reason, str(result.get("errorMessage") or "")[:300])
        raise PaymentRequired(f"Payment could not be settled: {explain(reason)}.")
    units = int(pending.requirements["amount"])
    record = {
        "protocol": "x402",
        "network": result.get("network") or pending.requirements["network"],
        "tx": result.get("transaction"),
        "from": str(result.get("payer") or pending.payer).lower(),
        "to": pending.requirements["payTo"].lower(),
        "to_ens": ens_name,
        "token": pending.requirements["asset"],
        "amount": str(Decimal(units) / (10**settings.payment_decimals)),
        "amount_units": str(units),
        "symbol": settings.payment_symbol,
        "nonce": pending.nonce,
        "settled_at": _now(),
    }
    if settings.hosted_demo:
        await blobstore.put_json(_claim_key(settings, pending.nonce), record)
    else:
        _claim_path(settings, pending.nonce).write_text(json.dumps(record, indent=2))
    return record


def settlement_header(record: dict[str, Any]) -> str:
    """The PAYMENT-RESPONSE header for a settled payment."""
    return encode_header({
        "success": True,
        "payer": record["from"],
        "transaction": record["tx"],
        "network": record["network"],
        "amount": record["amount_units"],
    })


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")
