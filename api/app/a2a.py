"""A2A (Agent2Agent protocol) for each service: an Agent Card and a JSON-RPC endpoint.

Follows A2A 1.0 (https://a2a-protocol.org/latest/specification/) and still answers 0.3
clients (`message/send`, `kind` fields, lower-case task states). Paid runs use the A2A
x402 extension (standalone flow, google-agentic-commerce/a2a-x402 spec v0.2) and the same
verify → run → settle path as POST /services/{label}/run-from-urls.

A message without files gets a quote. A message with files gets a task: on a paid service
it waits in `input-required` with the x402 payment requirements; the client signs one and
sends it back on the same task (`x402.payment.status: payment-submitted`). The task id
carries the request, so the paid follow-up works on any server instance.
"""

from __future__ import annotations

import base64
import binascii
import json
import re
import uuid
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any

import httpx

from app.config import Settings
from app.demo import run_demo
from app.payments import PaymentRequired, encode_header, payment_required
from app.runner import execute_from_urls, execute_input
from app.services import (
    DEMO_LABEL,
    Service,
    code_sha256,
    ens_name,
    input_spec,
    payment_info,
    service_urls,
    validate_file_count,
    validate_text_input,
)

X402_EXTENSION = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2"
VERSIONS = ("1.0", "0.3")
MODES = ["application/json", "text/plain"]

_URL = re.compile(r"https?://[^\s<>\"']+")
_TX_HASH = re.compile(r"0x[0-9a-fA-F]{64}")
# Chain words people write in a message ("explain 0x… on base sepolia").
_CHAIN_WORDS = (
    ("base-sepolia", ("base-sepolia", "base sepolia", "basesepolia")),
    ("sepolia", ("sepolia",)),
    ("base", ("base",)),
    ("ethereum", ("ethereum", "mainnet")),
)
_TASK_PREFIX = "inv1."
_MAX_URL = 1024
_TASKS: OrderedDict[str, dict[str, Any]] = OrderedDict()  # recent tasks of this process
_MAX_TASKS = 256

_V1_STATES = {
    "completed": "TASK_STATE_COMPLETED",
    "failed": "TASK_STATE_FAILED",
    "canceled": "TASK_STATE_CANCELED",
    "rejected": "TASK_STATE_REJECTED",
    "input-required": "TASK_STATE_INPUT_REQUIRED",
}
# A2A 0.3 method names → 1.0 names.
_V03_METHODS = {
    "message/send": "SendMessage",
    "message/stream": "SendStreamingMessage",
    "tasks/get": "GetTask",
    "tasks/cancel": "CancelTask",
    "tasks/resubscribe": "SubscribeToTask",
    "tasks/pushNotificationConfig/set": "CreateTaskPushNotificationConfig",
    "tasks/pushNotificationConfig/get": "GetTaskPushNotificationConfig",
    "tasks/pushNotificationConfig/list": "ListTaskPushNotificationConfigs",
    "tasks/pushNotificationConfig/delete": "DeleteTaskPushNotificationConfig",
    "agent/getAuthenticatedExtendedCard": "GetExtendedAgentCard",
}


# ---------------------------------------------------------------- agent card


def agent_card(service: Service, settings: Settings) -> dict[str, Any]:
    """The Agent Card served at /services/{label}/.well-known/agent-card.json."""
    urls = service_urls(service, settings)
    endpoint = urls["a2a"]
    files = str(service.min_files) if service.min_files == service.max_files else f"{service.min_files}-{service.max_files}"
    price = f"{service.price} {settings.payment_symbol}"
    skills: list[dict[str, Any]] = []
    if not settings.demo_only and service.takes_text:
        paid = (
            f" Price: {price} per run, paid with x402 on {settings.payment_network} before the result is returned."
            if settings.payments_enabled
            else ""
        )
        fields = ", ".join(f.name + ("" if f.required else " (optional)") for f in service.fields)
        example = {f.name: f.example for f in service.fields if f.example}
        skills.append({
            "id": service.label,
            "name": service.title,
            "description": (
                f"{service.description} Send a data part {{\"input\": {{...}}}} with {fields}, "
                "or just write the transaction hash (and chain) in text. A message without one gets the price."
                f"{paid}"
            ),
            "tags": ["ethereum", "base", "transactions", "explainer", "ens"],
            "examples": [json.dumps({"input": example}), f"Explain {example.get('tx_hash', '0x…')} on base-sepolia",
                         "What does a run cost?"],
            "inputModes": MODES,
            "outputModes": MODES,
        })
    elif not settings.demo_only:
        paid = (
            f" Price: {price} per run, paid with x402 on {settings.payment_network} before the result is returned."
            if settings.payments_enabled
            else ""
        )
        skills.append({
            "id": service.label,
            "name": service.title,
            "description": (
                f"{service.description} Send {files} public mzML file URL(s): a data part "
                '{"file_urls": [...]}, URL or file parts, or URLs in text. A message without files gets the price.'
                f"{paid}"
            ),
            "tags": ["gc-ms", "mass spectrometry", "mzML", "chemistry"],
            "examples": ['{"file_urls": ["https://example.org/run1.mzML"]}', "What does a run cost?"],
            "inputModes": MODES,
            "outputModes": MODES,
        })
    if service.label == DEMO_LABEL:
        skills.append({
            "id": "sample",
            "name": f"{service.title} on the bundled sample",
            "description": 'Free: runs on Invoka\'s bundled synthetic GC-MS sample. Send "sample" or {"sample": true}.',
            "tags": ["gc-ms", "demo", "free"],
            "examples": ["sample", '{"sample": true}'],
            "inputModes": MODES,
            "outputModes": MODES,
        })
    extensions = []
    if settings.payments_enabled:
        extensions.append({
            "uri": X402_EXTENSION,
            "description": f"Paid runs: {price} with x402 ({settings.payment_network}), settled after the analysis works.",
            "required": False,
        })
    return {
        "name": ens_name(service, settings),
        "description": f"{service.title}. {service.description} An Invoka service, also reachable by its ENS name.",
        "supportedInterfaces": [
            {"url": endpoint, "protocolBinding": "JSONRPC", "protocolVersion": "1.0"},
            {"url": endpoint, "protocolBinding": "JSONRPC", "protocolVersion": "0.3"},
        ],
        "provider": {"organization": "Invoka", "url": settings.public_url},
        "version": f"0.2.0+{code_sha256()[:12]}",
        "documentationUrl": urls["manifest"],
        "capabilities": {"streaming": False, "pushNotifications": False, "extensions": extensions},
        "defaultInputModes": MODES,
        "defaultOutputModes": MODES,
        "skills": skills,
        # A2A 0.3 clients read these three fields instead of supportedInterfaces.
        "url": endpoint,
        "preferredTransport": "JSONRPC",
        "protocolVersion": "0.3.0",
    }


# ---------------------------------------------------------------- JSON-RPC


async def handle(service: Service, settings: Settings, body: Any, version: str | None) -> dict[str, Any]:
    """Answer one JSON-RPC request. Errors use the A2A codes."""
    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0" or not isinstance(body.get("method"), str):
        return rpc_error(body.get("id") if isinstance(body, dict) else None, -32600, "Invalid JSON-RPC request.")
    rid, method = body.get("id"), body["method"]
    requested = ".".join((version or "").strip().split(".")[:2])
    if requested and requested not in VERSIONS:
        return rpc_error(rid, -32009, f"A2A version {requested} is not supported.", {"supportedVersions": list(VERSIONS)})
    v1 = method not in _V03_METHODS  # 1.0 names are PascalCase; reply in the shape of the request
    name = _V03_METHODS.get(method, method)
    params = body.get("params") if isinstance(body.get("params"), dict) else {}
    if name == "SendMessage":
        return await _send_message(service, settings, rid, params, v1)
    if name in ("GetTask", "CancelTask"):
        task = _TASKS.get(params.get("id")) if isinstance(params.get("id"), str) else None
        if task is None:
            return rpc_error(rid, -32001, "Task not found. Tasks are kept in memory only until they finish.")
        if name == "CancelTask":
            if task["state"] != "input-required":
                return rpc_error(rid, -32002, f"Task is {task['state']} and cannot be canceled.")
            task = _task(task["id"], task["contextId"], "canceled", "Canceled. Nothing was run or charged.")
        return _ok(rid, _task_json(task, v1))
    if name in ("SendStreamingMessage", "SubscribeToTask", "ListTasks"):
        return rpc_error(rid, -32004, f"{method} is not supported: tasks finish within the request.")
    if "PushNotification" in name:
        return rpc_error(rid, -32003, "Push notifications are not supported.")
    if name == "GetExtendedAgentCard":
        return rpc_error(rid, -32007, "There is no extended agent card.")
    return rpc_error(rid, -32601, f"Method {method} not found.")


async def _send_message(service: Service, settings: Settings, rid: Any, params: dict[str, Any], v1: bool) -> dict[str, Any]:
    message = params.get("message")
    if not isinstance(message, dict) or not isinstance(message.get("parts"), list):
        return rpc_error(rid, -32602, "params.message with parts is required.")
    request = _read_message(message)
    meta = message.get("metadata") if isinstance(message.get("metadata"), dict) else {}
    paying = meta.get("x402.payment.status") == "payment-submitted" and isinstance(meta.get("x402.payment.payload"), dict)
    context_id = str(message.get("contextId") or uuid.uuid4())

    task_id = message.get("taskId")
    if task_id:
        known = _TASKS.get(task_id)
        if known and known["state"] != "input-required":
            return rpc_error(rid, -32004, f"Task is already {known['state']}. Send a new message to start a new task.")
        stored = _decode_task(task_id, service)
        if stored is None:
            return rpc_error(rid, -32001, "Task not found.")
        context_id = stored.get("c") or context_id
        if meta.get("x402.payment.status") == "payment-rejected":
            task = _task(task_id, context_id, "canceled", "Payment declined. Nothing was run or charged.",
                         {"x402.payment.status": "payment-rejected"})
        elif paying:
            task = await _run(service, settings, task_id, context_id, stored["r"], meta["x402.payment.payload"])
        else:
            task = _payment_task(service, settings, task_id, context_id)
        return _ok(rid, _send_result(_task_json(task, v1), v1))

    if request["sample"]:
        if service.label != DEMO_LABEL:
            return _ok(rid, _send_result(_message_json("Only the gcms-profile service has a bundled sample.", None, context_id, v1), v1))
        bundle = await run_demo(settings)
        task = _done(service, settings, str(uuid.uuid4()), context_id, bundle["report"])
        return _ok(rid, _send_result(_task_json(task, v1), v1))
    has_work = bool(request["input"]) if service.takes_text else bool(request["file_urls"])
    if not has_work:
        return _ok(rid, _send_result(_quote(service, settings, context_id, request["raw_file"], v1), v1))

    task_id = _encode_task(service, context_id, request)
    try:
        if service.takes_text:
            validate_text_input(service, request["input"])
        else:
            validate_file_count(service, len(request["file_urls"]))
        if settings.demo_only:
            raise ValueError("The public demo runs the bundled sample only: send \"sample\" to gcms-profile.")
    except ValueError as exc:
        return _ok(rid, _send_result(_task_json(_task(task_id, context_id, "rejected", str(exc)), v1), v1))
    if not settings.payments_enabled or paying:
        task = await _run(service, settings, task_id, context_id, request, meta.get("x402.payment.payload") if paying else None)
    else:
        task = _payment_task(service, settings, task_id, context_id)
    return _ok(rid, _send_result(_task_json(task, v1), v1))


async def _run(
    service: Service, settings: Settings, task_id: str, context_id: str, request: dict[str, Any], payload: dict[str, Any] | None
) -> dict[str, Any]:
    """The same path as POST /run-from-urls: verify the payment, download, run, settle."""
    noise = request.get("noise")
    noise = float(noise) if isinstance(noise, (int, float)) else settings.default_noise_threshold_percent
    header = encode_header(payload) if payload is not None else None
    try:
        if service.takes_text:
            report, _ = await execute_input(
                service, request.get("input") or {}, settings, header, service_urls(service, settings)["a2a"],
                request.get("goal"), None,
            )
        else:
            report, _ = await execute_from_urls(
                service, request["file_urls"], noise, settings, header, service_urls(service, settings)["a2a"],
                request.get("goal"), None,
            )
    except PaymentRequired as exc:
        required = exc.required or _required(service, settings)
        meta = {"x402.payment.status": "payment-failed", "x402.payment.error": _payment_error(str(exc)),
                "x402.payment.required": required}
        return _task(task_id, context_id, "input-required", f"{exc} Nothing was charged.", meta)
    except (ValueError, RuntimeError, httpx.HTTPError) as exc:
        return _task(task_id, context_id, "failed", f"The run failed, so nothing was charged: {exc}")
    return _done(service, settings, task_id, context_id, report)


def _done(service: Service, settings: Settings, task_id: str, context_id: str, report: dict[str, Any]) -> dict[str, Any]:
    payment = report.get("payment") or {}
    meta: dict[str, Any] = {}
    if payment.get("tx"):
        meta = {
            "x402.payment.status": "payment-completed",
            "x402.payment.receipts": [{
                "success": True,
                "transaction": payment["tx"],
                "network": payment.get("network"),
                "payer": payment.get("from"),
            }],
        }
    text = f"{service.title} finished. Report {report.get('id')}: {settings.public_url}/reports/{report.get('id')}"
    artifact = {"artifactId": "report", "name": "report", "data": report}
    return _task(task_id, context_id, "completed", text, meta, [artifact])


def _required(service: Service, settings: Settings) -> dict[str, Any]:
    return payment_required(
        settings, price=service.price, ens_name=ens_name(service, settings),
        url=service_urls(service, settings)["a2a"], description=service.title,
    )


def _payment_task(service: Service, settings: Settings, task_id: str, context_id: str) -> dict[str, Any]:
    text = (
        f"{ens_name(service, settings)} costs {service.price} {settings.payment_symbol} per run. "
        "Sign one of x402.payment.required.accepts and send it on this task as x402.payment.payload, "
        "with x402.payment.status set to payment-submitted."
    )
    meta = {"x402.payment.status": "payment-required", "x402.payment.required": _required(service, settings)}
    return _task(task_id, context_id, "input-required", text, meta)


def _quote(service: Service, settings: Settings, context_id: str, raw_file: bool, v1: bool) -> dict[str, Any]:
    files = f"{service.min_files}" if service.min_files == service.max_files else f"{service.min_files} to {service.max_files}"
    price = f"{service.price} {settings.payment_symbol}" if settings.payments_enabled else None
    if service.takes_text:
        text = (f"{service.title}: {price or 'free'} per run. Send {{\"input\": {{...}}}} with "
                f"{', '.join(f.name for f in service.fields)}, or write the transaction hash in text.")
        data = {
            "service": ens_name(service, settings),
            "price": price,
            "payment": payment_info(service, settings),
            "input": {"fields": input_spec(service)},
        }
        return _message_json(text, data, context_id, v1)
    text = f"{service.title}: {price or 'free'} per run. Send {files} public mzML file URL(s) to run it."
    if raw_file:
        text += " File bytes are not accepted; send URLs."
    data = {
        "service": ens_name(service, settings),
        "price": price,
        "payment": payment_info(service, settings),
        "input": {"file_urls": {"min": service.min_files, "max": service.max_files, "format": "mzML or mzML.gz"}},
    }
    return _message_json(text, data, context_id, v1)


def _payment_error(detail: str) -> str:
    """A short x402 error code for x402.payment.error."""
    text = detail.lower()
    if "settled" in text:
        return "SETTLEMENT_FAILED"
    if "already" in text:
        return "DUPLICATE_NONCE"
    if "less than" in text or "(amount)" in text:
        return "INVALID_AMOUNT"
    if "(network)" in text:
        return "NETWORK_MISMATCH"
    return "INVALID_PAYMENT"


# ---------------------------------------------------------------- messages and tasks


def _read_message(message: dict[str, Any]) -> dict[str, Any]:
    """File URLs, goal and options from any mix of 1.0 and 0.3 parts."""
    texts: list[str] = []
    urls: list[str] = []
    data: dict[str, Any] = {}
    raw_file = False
    for part in message.get("parts") or []:
        if not isinstance(part, dict):
            continue
        if isinstance(part.get("text"), str):
            texts.append(part["text"])
        elif isinstance(part.get("data"), dict):
            data.update(part["data"])
        elif isinstance(part.get("url"), str):
            urls.append(part["url"])
        elif isinstance(part.get("file"), dict) and isinstance(part["file"].get("uri"), str):
            urls.append(part["file"]["uri"])
        elif "raw" in part or "file" in part:
            raw_file = True
    text = " ".join(t.strip() for t in texts if t.strip())
    listed = data.get("file_urls") if isinstance(data.get("file_urls"), list) else []
    found = [u.rstrip(".,;)]") for u in _URL.findall(text)]
    file_urls = [u for u in [*listed, *urls, *found] if isinstance(u, str) and u.startswith(("https://", "http://")) and len(u) <= _MAX_URL]
    goal = data.get("goal") if isinstance(data.get("goal"), str) else _URL.sub("", text).strip()
    return {
        "input": _text_input(data, text),
        "file_urls": list(dict.fromkeys(file_urls)),
        "goal": (goal or "")[:500] or None,
        "noise": data.get("noise_threshold_percent"),
        "sample": data.get("sample") is True or text.lower() in ("sample", "run the sample"),
        "raw_file": raw_file,
    }


def _text_input(data: dict[str, Any], text: str) -> dict[str, Any]:
    """A text service's input from a data part ({"input": {...}} or the fields at top level), or from text."""
    if isinstance(data.get("input"), dict):
        return {k: v for k, v in data["input"].items() if isinstance(v, (str, int))}
    found = {k: data[k] for k in ("tx_hash", "chain") if isinstance(data.get(k), str)}
    if "tx_hash" not in found and (match := _TX_HASH.search(text)):
        found["tx_hash"] = match.group(0)
        lowered = text.lower()
        for key, words in _CHAIN_WORDS:
            if any(re.search(rf"\b{re.escape(w)}\b", lowered) for w in words):
                found.setdefault("chain", key)
                break
    return found


def _encode_task(service: Service, context_id: str, request: dict[str, Any]) -> str:
    work = {"input": request["input"]} if service.takes_text else {"file_urls": request["file_urls"]}
    body = {
        "s": service.label,
        "c": context_id,
        "r": {**work, "goal": request.get("goal"), "noise": request.get("noise")},
        "n": uuid.uuid4().hex[:12],
    }
    raw = json.dumps(body, separators=(",", ":")).encode()
    return _TASK_PREFIX + base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _decode_task(task_id: Any, service: Service) -> dict[str, Any] | None:
    if not isinstance(task_id, str) or not task_id.startswith(_TASK_PREFIX) or len(task_id) > 16384:
        return None
    raw = task_id[len(_TASK_PREFIX):]
    try:
        body = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
    except (ValueError, binascii.Error):
        return None
    if not isinstance(body, dict) or body.get("s") != service.label or not isinstance(body.get("r"), dict):
        return None
    request = body["r"]
    if service.takes_text:
        return body if isinstance(request.get("input"), dict) and request["input"] else None
    urls = request.get("file_urls")
    if not isinstance(urls, list) or not urls or not all(isinstance(u, str) for u in urls):
        return None
    return body


def _task(
    task_id: str, context_id: str, state: str, text: str,
    metadata: dict[str, Any] | None = None, artifacts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    task = {
        "id": task_id, "contextId": context_id, "state": state, "text": text,
        "metadata": metadata or {}, "artifacts": artifacts or [],
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
    }
    _TASKS[task_id] = task
    _TASKS.move_to_end(task_id)
    while len(_TASKS) > _MAX_TASKS:
        _TASKS.popitem(last=False)
    return task


def _text_part(text: str, v1: bool) -> dict[str, Any]:
    return {"text": text} if v1 else {"kind": "text", "text": text}


def _data_part(data: Any, v1: bool) -> dict[str, Any]:
    return {"data": data, "mediaType": "application/json"} if v1 else {"kind": "data", "data": data}


def _message_json(
    text: str, data: Any, context_id: str, v1: bool, task_id: str | None = None, metadata: dict[str, Any] | None = None
) -> dict[str, Any]:
    message: dict[str, Any] = {
        "messageId": str(uuid.uuid4()),
        "role": "ROLE_AGENT" if v1 else "agent",
        "parts": [_text_part(text, v1)] + ([_data_part(data, v1)] if data is not None else []),
        "contextId": context_id,
    }
    if task_id:
        message["taskId"] = task_id
    if metadata:
        message["metadata"] = metadata
    if not v1:
        message["kind"] = "message"
    return message


def _task_json(task: dict[str, Any], v1: bool) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": task["id"],
        "contextId": task["contextId"],
        "status": {
            "state": _V1_STATES[task["state"]] if v1 else task["state"],
            "message": _message_json(task["text"], None, task["contextId"], v1, task["id"], task["metadata"]),
            "timestamp": task["timestamp"],
        },
    }
    if task["artifacts"]:
        out["artifacts"] = [
            {"artifactId": a["artifactId"], "name": a["name"], "parts": [_data_part(a["data"], v1)]}
            for a in task["artifacts"]
        ]
    if not v1:
        out["kind"] = "task"
    return out


def _send_result(payload: dict[str, Any], v1: bool) -> dict[str, Any]:
    """1.0 wraps the result as {"task": …} or {"message": …}; 0.3 returns it bare."""
    if not v1:
        return payload
    return {"message": payload} if "messageId" in payload else {"task": payload}


def _ok(rid: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def rpc_error(rid: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    error: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": rid, "error": error}
