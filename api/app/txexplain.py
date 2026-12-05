"""explain-tx: a plain-English explanation of one EVM transaction.

Everything here is deterministic: the transaction, its receipt and logs are read over public
JSON-RPC, the call is decoded with a local ABI table (and an optional public signature lookup
for selectors the table does not know), token symbols and decimals are read from the token
contracts, and addresses get their ENS primary names where they have one. The AI summary
(services.py) is written on top of this result, never instead of it.
"""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

import httpx

from app.config import Settings

# ---------------------------------------------------------------- chains


@dataclass(frozen=True)
class Chain:
    key: str
    chain_id: int
    name: str
    default_rpc: str
    explorer: str
    # Where its addresses' ENS primary names live, and the ENSIP-11 coin type to ask for.
    ens_chain: str
    coin_type: int


CHAINS: dict[str, Chain] = {
    c.key: c
    for c in (
        Chain("ethereum", 1, "Ethereum", "https://ethereum-rpc.publicnode.com", "https://etherscan.io",
              "ethereum", 60),
        Chain("base", 8453, "Base", "https://mainnet.base.org", "https://basescan.org",
              "ethereum", 0x80000000 | 8453),
        Chain("sepolia", 11155111, "Sepolia", "https://ethereum-sepolia-rpc.publicnode.com",
              "https://sepolia.etherscan.io", "sepolia", 60),
        Chain("base-sepolia", 84532, "Base Sepolia", "https://sepolia.base.org",
              "https://sepolia.basescan.org", "sepolia", 0x80000000 | 84532),
    )
}
# Order tried when the caller does not say which chain: testnets first (where this
# marketplace's own payments live), then mainnets.
AUTO_ORDER = ("base-sepolia", "sepolia", "base", "ethereum")
RPC_ENV = {"ethereum": "ETHEREUM_RPC_URL", "base": "BASE_RPC_URL", "sepolia": "SEPOLIA_RPC_URL",
           "base-sepolia": "BASE_SEPOLIA_RPC_URL"}

_ALIASES = {
    "eth": "ethereum", "mainnet": "ethereum", "ethereum-mainnet": "ethereum", "1": "ethereum",
    "eip155:1": "ethereum",
    "base-mainnet": "base", "8453": "base", "eip155:8453": "base",
    "eth-sepolia": "sepolia", "ethereum-sepolia": "sepolia", "11155111": "sepolia",
    "eip155:11155111": "sepolia",
    "basesepolia": "base-sepolia", "base_sepolia": "base-sepolia", "base sepolia": "base-sepolia",
    "84532": "base-sepolia", "eip155:84532": "base-sepolia",
}

TX_HASH = re.compile(r"^0x[0-9a-fA-F]{64}$")
UNIVERSAL_RESOLVER = "0xeeeeeeee14d718c2b47d9923deab1335e144eeee"
MAX_UINT256 = 2**256 - 1


def normalize_chain(value: Any) -> str | None:
    """A chain key from CHAINS, None for "find it", ValueError for anything else."""
    if value is None:
        return None
    text = str(value).strip().lower()
    if text in ("", "auto", "any"):
        return None
    key = _ALIASES.get(text, text)
    if key not in CHAINS:
        raise ValueError(f"Unknown chain '{value}'. Use one of: {', '.join(CHAINS)} (or leave it empty).")
    return key


def normalize_hash(value: Any) -> str:
    text = str(value or "").strip()
    if not TX_HASH.match(text):
        raise ValueError("tx_hash must be a transaction hash: 0x followed by 64 hex characters.")
    return text.lower()


# ---------------------------------------------------------------- JSON-RPC


class RpcError(RuntimeError):
    pass


_RETRY_STATUS = {429, 500, 502, 503, 504}


class Rpc:
    """A small JSON-RPC client with timeouts and retries on busy or unreachable nodes."""

    def __init__(self, client: httpx.AsyncClient, url: str, timeout: float, delays: tuple[float, ...] = (0.5, 1.5)):
        self.client, self.url, self.timeout, self.delays = client, url, timeout, delays

    async def call(self, method: str, params: list[Any]) -> Any:
        body = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        last = ""
        for delay in (*self.delays, None):
            try:
                resp = await self.client.post(self.url, json=body, timeout=self.timeout)
            except httpx.HTTPError as exc:
                last = f"{type(exc).__name__}"
            else:
                if resp.status_code in _RETRY_STATUS:
                    last = f"HTTP {resp.status_code}"
                elif not resp.is_success:
                    raise RpcError(f"{method}: HTTP {resp.status_code}")
                else:
                    try:
                        data = resp.json()
                    except ValueError as exc:
                        raise RpcError(f"{method}: the node did not return JSON") from exc
                    if isinstance(data, dict) and data.get("error"):
                        err = data["error"]
                        message = err.get("message") if isinstance(err, dict) else str(err)
                        raise RpcError(f"{method}: {message}")
                    return data.get("result") if isinstance(data, dict) else None
            if delay is None:
                break
            await asyncio.sleep(delay)
        raise RpcError(f"{method}: node unreachable ({last})")

    async def eth_call(self, to: str, data: str) -> bytes | None:
        """eth_call at the latest block; None when it reverts or the node refuses."""
        try:
            result = await self.call("eth_call", [{"to": to, "data": data}, "latest"])
        except RpcError:
            return None
        if not isinstance(result, str) or not result.startswith("0x"):
            return None
        try:
            return bytes.fromhex(result[2:])
        except ValueError:
            return None


def rpc_url(settings: Settings, key: str) -> str:
    return (settings.tx_rpc_urls or {}).get(key) or CHAINS[key].default_rpc


# ---------------------------------------------------------------- ABI decoding


def _split_top(text: str) -> list[str]:
    parts, depth, start = [], 0, 0
    for i, ch in enumerate(text):
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(text[start:i])
            start = i + 1
    if text[start:]:
        parts.append(text[start:])
    return [p.strip() for p in parts]


def parse_type(t: str) -> tuple:
    t = t.strip()
    if t.endswith("]"):
        i = t.rindex("[")
        n = t[i + 1:-1]
        return ("array", parse_type(t[:i]), int(n) if n else None)
    if t.startswith("("):
        return ("tuple", [parse_type(p) for p in _split_top(t[1:-1])])
    if t.startswith("tuple("):
        return parse_type(t[5:])
    return ("base", t)


def _dynamic(node: tuple) -> bool:
    if node[0] == "base":
        return node[1] in ("bytes", "string")
    if node[0] == "array":
        return node[2] is None or _dynamic(node[1])
    return any(_dynamic(n) for n in node[1])


def _head_size(node: tuple) -> int:
    if _dynamic(node):
        return 32
    if node[0] == "array":
        return node[2] * _head_size(node[1])
    if node[0] == "tuple":
        return sum(_head_size(n) for n in node[1])
    return 32


def _word(data: bytes, pos: int) -> bytes:
    if pos < 0 or pos + 32 > len(data):
        raise ValueError("ABI data is too short.")
    return data[pos:pos + 32]


def _decode_value(node: tuple, data: bytes, pos: int) -> Any:
    kind = node[0]
    if kind == "tuple":
        return _decode_seq(node[1], data, pos)
    if kind == "array":
        if node[2] is None:
            n = int.from_bytes(_word(data, pos), "big")
            if n > 4096:
                raise ValueError("ABI array is implausibly long.")
            return _decode_seq([node[1]] * n, data, pos + 32)
        return _decode_seq([node[1]] * node[2], data, pos)
    t = node[1]
    if t in ("bytes", "string"):
        n = int.from_bytes(_word(data, pos), "big")
        if pos + 32 + n > len(data):
            raise ValueError("ABI bytes run past the end of the data.")
        raw = data[pos + 32:pos + 32 + n]
        return raw.decode("utf-8", "replace") if t == "string" else "0x" + raw.hex()
    w = _word(data, pos)
    if t == "address":
        return "0x" + w[12:].hex()
    if t == "bool":
        return int.from_bytes(w, "big") != 0
    if t.startswith("uint"):
        return int.from_bytes(w, "big")
    if t.startswith("int"):
        return int.from_bytes(w, "big", signed=True)
    if t.startswith("bytes"):
        return "0x" + w[: int(t[5:] or 32)].hex()
    raise ValueError(f"Unsupported ABI type {t}.")


def _decode_seq(nodes: list[tuple], data: bytes, base: int) -> list[Any]:
    out, pos = [], base
    for node in nodes:
        if _dynamic(node):
            offset = int.from_bytes(_word(data, pos), "big")
            out.append(_decode_value(node, data, base + offset))
            pos += 32
        else:
            out.append(_decode_value(node, data, pos))
            pos += _head_size(node)
    return out


def abi_decode(types: list[str], data: bytes) -> list[Any]:
    return _decode_seq([parse_type(t) for t in types], data, 0)


def abi_encode_call(selector: str, address_bytes: bytes, coin_type: int) -> str:
    """reverse(bytes,uint256) calldata (the one call that needs encoding here)."""
    head = (64).to_bytes(32, "big") + coin_type.to_bytes(32, "big")
    tail = len(address_bytes).to_bytes(32, "big") + address_bytes.ljust(32, b"\0")
    return selector + (head + tail).hex()


# ---------------------------------------------------------------- what we know


@dataclass(frozen=True)
class Fn:
    name: str
    types: tuple[str, ...]
    params: tuple[str, ...]
    # Short family used for headlines: erc20, swap, wrap, eip3009, batch, ens, nft, ...
    family: str = ""


_SWAP02_SINGLE = "(address,address,uint24,address,uint256,uint256,uint160)"
_SWAP01_SINGLE = "(address,address,uint24,address,uint256,uint256,uint256,uint160)"

FUNCTIONS: dict[str, Fn] = {
    "0xa9059cbb": Fn("transfer", ("address", "uint256"), ("to", "amount"), "erc20"),
    "0x095ea7b3": Fn("approve", ("address", "uint256"), ("spender", "amount"), "erc20"),
    "0x23b872dd": Fn("transferFrom", ("address", "address", "uint256"), ("from", "to", "amount"), "erc20"),
    "0x42842e0e": Fn("safeTransferFrom", ("address", "address", "uint256"), ("from", "to", "tokenId"), "nft"),
    "0xb88d4fde": Fn("safeTransferFrom", ("address", "address", "uint256", "bytes"), ("from", "to", "tokenId", "data"), "nft"),
    "0xa22cb465": Fn("setApprovalForAll", ("address", "bool"), ("operator", "approved"), "nft"),
    "0xd0e30db0": Fn("deposit", (), (), "wrap"),
    "0x2e1a7d4d": Fn("withdraw", ("uint256",), ("amount",), "wrap"),
    "0xe3ee160e": Fn("transferWithAuthorization",
                     ("address", "address", "uint256", "uint256", "uint256", "bytes32", "uint8", "bytes32", "bytes32"),
                     ("from", "to", "value", "validAfter", "validBefore", "nonce", "v", "r", "s"), "eip3009"),
    "0xcf092995": Fn("transferWithAuthorization",
                     ("address", "address", "uint256", "uint256", "uint256", "bytes32", "bytes"),
                     ("from", "to", "value", "validAfter", "validBefore", "nonce", "signature"), "eip3009"),
    "0xef55bec6": Fn("receiveWithAuthorization",
                     ("address", "address", "uint256", "uint256", "uint256", "bytes32", "uint8", "bytes32", "bytes32"),
                     ("from", "to", "value", "validAfter", "validBefore", "nonce", "v", "r", "s"), "eip3009"),
    "0x04e45aaf": Fn("exactInputSingle", (_SWAP02_SINGLE,), ("params",), "swap"),
    "0x5023b4df": Fn("exactOutputSingle", (_SWAP02_SINGLE,), ("params",), "swap"),
    "0x414bf389": Fn("exactInputSingle", (_SWAP01_SINGLE,), ("params",), "swap"),
    "0xdb3e2198": Fn("exactOutputSingle", (_SWAP01_SINGLE,), ("params",), "swap"),
    "0xb858183f": Fn("exactInput", ("(bytes,address,uint256,uint256)",), ("params",), "swap"),
    "0x09b81346": Fn("exactOutput", ("(bytes,address,uint256,uint256)",), ("params",), "swap"),
    "0x472b43f3": Fn("swapExactTokensForTokens", ("uint256", "uint256", "address[]", "address"),
                     ("amountIn", "amountOutMin", "path", "to"), "swap"),
    "0x38ed1739": Fn("swapExactTokensForTokens", ("uint256", "uint256", "address[]", "address", "uint256"),
                     ("amountIn", "amountOutMin", "path", "to", "deadline"), "swap"),
    "0x7ff36ab5": Fn("swapExactETHForTokens", ("uint256", "address[]", "address", "uint256"),
                     ("amountOutMin", "path", "to", "deadline"), "swap"),
    "0x3593564c": Fn("execute", ("bytes", "bytes[]", "uint256"), ("commands", "inputs", "deadline"), "swap"),
    "0x24856bc3": Fn("execute", ("bytes", "bytes[]"), ("commands", "inputs"), "swap"),
    "0x12210e8a": Fn("refundETH", (), (), "swap-helper"),
    "0x49404b7c": Fn("unwrapWETH9", ("uint256", "address"), ("amountMinimum", "recipient"), "swap-helper"),
    "0x49616997": Fn("unwrapWETH9", ("uint256",), ("amountMinimum",), "swap-helper"),
    "0xdf2ab5bb": Fn("sweepToken", ("address", "uint256", "address"), ("token", "amountMinimum", "recipient"), "swap-helper"),
    "0xac9650d8": Fn("multicall", ("bytes[]",), ("calls",), "batch"),
    "0x5ae401dc": Fn("multicall", ("uint256", "bytes[]"), ("deadline", "calls"), "batch"),
    "0x1f0464d1": Fn("multicall", ("bytes32", "bytes[]"), ("previousBlockhash", "calls"), "batch"),
    "0x82ad56cb": Fn("aggregate3", ("(address,bool,bytes)[]",), ("calls",), "batch"),
    "0x252dba42": Fn("aggregate", ("(address,bytes)[]",), ("calls",), "batch"),
    "0x174dea71": Fn("aggregate3Value", ("(address,bool,uint256,bytes)[]",), ("calls",), "batch"),
    "0x10f13a8c": Fn("setText", ("bytes32", "string", "string"), ("node", "key", "value"), "ens"),
    "0xc7279f88": Fn("setText", ("bytes", "string", "string"), ("name", "key", "value"), "ens"),
    "0xd5fa2b00": Fn("setAddr", ("bytes32", "address"), ("node", "addr"), "ens"),
    "0xb4436dde": Fn("setAddress", ("bytes", "uint256", "bytes"), ("name", "coinType", "addressBytes"), "ens"),
    "0xeb4b73bb": Fn("setData", ("bytes", "string", "bytes"), ("name", "key", "value"), "ens"),
    "0xc47f0027": Fn("setName", ("string",), ("name",), "ens"),
    "0xbc7b6d62": Fn("setResolver", ("uint256", "address"), ("tokenId", "resolver"), "ens"),
    "0x85f3e643": Fn("register", ("string", "address", "address", "address", "uint256", "uint64"),
                     ("label", "owner", "registry", "resolver", "roleBitmap", "expiry"), "ens"),
    "0xf2c298be": Fn("register", ("string",), ("agentURI",), "erc8004"),
    "0x0af28bd3": Fn("setAgentURI", ("uint256", "string"), ("agentId", "newURI"), "erc8004"),
}

EV_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
EV_APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925"
EV_DEPOSIT = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c"
EV_WITHDRAWAL = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65"
EV_AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5"
EV_SWAP_V3 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67"
EV_APPROVAL_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31"

# Well-known contracts, labelled so a reader sees "Uniswap SwapRouter02" instead of hex.
KNOWN: dict[str, str] = {
    "0xca11bde05977b3631167028862be2a173976ca11": "Multicall3",
    "0x4200000000000000000000000000000000000006": "WETH",
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "WETH",
    "0xfff9976782d46cc05630d1f6ebab18b2324d6b14": "WETH",
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC",
    "0x036cbd53842c5426634e7929541ec2318f3dcf7e": "USDC",
    "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238": "USDC",
    "0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
    "0x6b175474e89094c44da98b954eedeac495271d0f": "DAI",
    "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": "Uniswap SwapRouter02",
    "0x2626664c2603336e57b271c5c0b26f421741e481": "Uniswap SwapRouter02",
    "0x94cc0aac535ccdb3c01d6787d6413c739ae12bc4": "Uniswap SwapRouter02",
    "0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e": "Uniswap SwapRouter02",
    "0xe592427a0aece92de3edee1f18e0157c05861564": "Uniswap SwapRouter",
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d": "Uniswap V2 Router",
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad": "Uniswap Universal Router",
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af": "Uniswap Universal Router",
    "0x000000000022d473030f116ddee9f6b43ac78ba3": "Uniswap Permit2",
    "0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e": "ENS Registry",
    UNIVERSAL_RESOLVER: "ENS Universal Resolver",
    "0x8004a818bfb912233c491871b3d84c89a494bd9e": "ERC-8004 Identity Registry",
}


def known_labels(settings: Settings) -> dict[str, str]:
    labels = dict(KNOWN)
    if settings.buyer_agent_address:
        labels[settings.buyer_agent_address.lower()] = f"{settings.buyer_agent_label}.{settings.ens_parent_name}"
    if settings.payee_address:
        labels.setdefault(settings.payee_address.lower(), f"{settings.ens_parent_name} service payee")
    return labels


def known_roles(settings: Settings) -> dict[str, str]:
    """What this marketplace's own addresses are, shown next to their names."""
    roles = {}
    if settings.buyer_agent_address:
        roles[settings.buyer_agent_address.lower()] = "Invoka buyer agent"
    if settings.payee_address:
        roles.setdefault(settings.payee_address.lower(), "Invoka service payee")
    return roles


# ---------------------------------------------------------------- formatting


def fmt_units(raw: int, decimals: int, max_dp: int = 6) -> str:
    if raw == 0:
        return "0"
    value = Decimal(raw) / (Decimal(10) ** decimals)
    q = value.quantize(Decimal(1).scaleb(-max_dp))
    if q == 0:
        return f"<{Decimal(1).scaleb(-max_dp):f}"
    text = f"{q:,f}"
    return text.rstrip("0").rstrip(".") if "." in text else text


def short(address: str | None) -> str:
    return f"{address[:6]}…{address[-4:]}" if address and len(address) > 12 else (address or "")


def dns_decode(hex_name: str) -> str:
    """DNS wire-format name (ENSv2 resolvers take these) → dotted name."""
    try:
        raw = bytes.fromhex(hex_name[2:] if hex_name.startswith("0x") else hex_name)
    except ValueError:
        return hex_name
    labels, i = [], 0
    while i < len(raw) and raw[i]:
        n = raw[i]
        labels.append(raw[i + 1:i + 1 + n].decode("utf-8", "replace"))
        i += 1 + n
    return ".".join(labels) or hex_name


def _int(value: Any) -> int | None:
    if isinstance(value, int):
        return value
    if isinstance(value, str) and value.startswith("0x"):
        try:
            return int(value, 16)
        except ValueError:
            return None
    return None


# ---------------------------------------------------------------- the explainer


class Explainer:
    def __init__(self, settings: Settings, chain: Chain, rpc: Rpc, client: httpx.AsyncClient):
        self.settings, self.chain, self.rpc, self.client = settings, chain, rpc, client
        self.labels = known_labels(settings)
        self.roles = known_roles(settings)
        self.tokens: dict[str, dict[str, Any]] = {}
        self.names: dict[str, str | None] = {}
        self.contracts: dict[str, bool] = {}
        self.warnings: list[str] = []

    # ---- token metadata and names

    async def load_tokens(self, addresses: set[str]) -> None:
        async def one(addr: str) -> None:
            symbol_raw, decimals_raw = await asyncio.gather(
                self.rpc.eth_call(addr, "0x95d89b41"), self.rpc.eth_call(addr, "0x313ce567")
            )
            symbol = _decode_symbol(symbol_raw) or self.labels.get(addr) or short(addr)
            decimals = int.from_bytes(decimals_raw[:32], "big") if decimals_raw and len(decimals_raw) >= 32 else None
            if decimals is not None and decimals > 36:
                decimals = None
            self.tokens[addr] = {"address": addr, "symbol": symbol, "decimals": decimals}

        todo = [a for a in addresses if a not in self.tokens][:12]
        await asyncio.gather(*(one(a) for a in todo))

    async def load_names(self, addresses: set[str]) -> None:
        if not self.settings.tx_ens_names:
            return
        todo = [a for a in addresses if a and a not in self.names][:12]
        if not todo:
            return
        ens_key = self.chain.ens_chain
        ens_rpc = Rpc(self.client, rpc_url(self.settings, ens_key), min(self.rpc.timeout, 8.0), delays=())

        # An L2 address may have a chain-specific primary name; else use its Ethereum one.
        coin_types = [self.chain.coin_type] + ([60] if self.chain.coin_type != 60 else [])

        async def one(addr: str) -> None:
            name = None
            for coin_type in coin_types:
                data = abi_encode_call("0x5d78a217", bytes.fromhex(addr[2:]), coin_type)
                raw = await ens_rpc.eth_call(UNIVERSAL_RESOLVER, data)
                if raw:
                    try:
                        name = abi_decode(["string", "address", "address"], raw)[0] or None
                    except ValueError:
                        name = None
                if name:
                    break
            self.names[addr] = name

        await asyncio.gather(*(one(a) for a in todo))

    async def load_code(self, addresses: set[str]) -> None:
        async def one(addr: str) -> None:
            try:
                code = await self.rpc.call("eth_getCode", [addr, "latest"])
            except RpcError:
                return
            self.contracts[addr] = isinstance(code, str) and len(code) > 2

        await asyncio.gather(*(one(a) for a in addresses if a and a not in self.contracts))

    def party(self, address: str | None) -> dict[str, Any] | None:
        if not address:
            return None
        addr = address.lower()
        ens = self.names.get(addr)
        label = self.labels.get(addr)
        out: dict[str, Any] = {"address": addr, "ens": ens, "label": label, "role": self.roles.get(addr),
                               "display": ens or label or short(addr)}
        if addr in self.contracts:
            out["is_contract"] = self.contracts[addr]
        return out

    def who(self, address: str | None) -> str:
        return (self.party(address) or {}).get("display") or "nobody"

    def amount(self, token: str | None, raw: int) -> str:
        """'0.5 USDC'; native ETH when token is None."""
        if token is None:
            return f"{fmt_units(raw, 18, 8)} ETH"
        meta = self.tokens.get(token.lower()) or {}
        symbol = meta.get("symbol") or short(token)
        decimals = meta.get("decimals")
        if raw == MAX_UINT256 or raw >= 2**255:
            return f"an unlimited amount of {symbol}"
        if decimals is None:
            return f"{raw} {symbol} (raw units)"
        return f"{fmt_units(raw, decimals, 8 if decimals > 8 else 6)} {symbol}"

    # ---- calls

    async def decode_call(self, target: str | None, data_hex: str, depth: int = 0) -> dict[str, Any] | None:
        if not data_hex or data_hex in ("0x", "0X"):
            return None
        selector = data_hex[:10].lower()
        try:
            body = bytes.fromhex(data_hex[10:])
        except ValueError:
            return {"selector": selector, "name": None, "source": "none", "target": target, "args": []}
        fn = FUNCTIONS.get(selector)
        source = "known"
        if fn is None:
            sig = await self.lookup_signature(selector)
            if sig:
                name, _, rest = sig.partition("(")
                types = tuple(_split_top(rest[:-1])) if rest.endswith(")") and rest[:-1] else ()
                fn = Fn(name, types, tuple(f"arg{i}" for i in range(len(types))))
                source = "lookup"
        call: dict[str, Any] = {"selector": selector, "target": target, "source": source if fn else "none"}
        if fn is None:
            call.update(name=None, signature=None, args=[])
            return call
        call.update(name=fn.name, signature=f"{fn.name}({','.join(fn.types)})", family=fn.family)
        try:
            values = abi_decode(list(fn.types), body)
        except ValueError:
            call["args"] = []
            call["decode_error"] = "The arguments did not match this signature."
            return call
        call["args"] = [{"name": n, "type": t, "value": _jsonable(v)} for n, t, v in zip(fn.params, fn.types, values)]
        call["_values"] = values
        if fn.family == "batch" and depth < 2:
            call["inner_calls"] = await self._inner_calls(fn, target, values, depth)
        return call

    async def _inner_calls(self, fn: Fn, target: str | None, values: list[Any], depth: int) -> list[dict[str, Any]]:
        inner: list[tuple[str | None, str]] = []
        if fn.name == "multicall":
            inner = [(target, d) for d in values[-1]]
        elif fn.name in ("aggregate3", "aggregate"):
            inner = [(c[0], c[-1]) for c in values[0]]
        elif fn.name == "aggregate3Value":
            inner = [(c[0], c[3]) for c in values[0]]
        out = []
        for to, data in inner[:20]:
            decoded = await self.decode_call(to.lower() if to else None, data, depth + 1)
            if decoded:
                out.append(decoded)
        return out

    async def lookup_signature(self, selector: str) -> str | None:
        if not self.settings.tx_signature_lookup:
            return None
        try:
            resp = await self.client.get(
                "https://api.openchain.xyz/signature-database/v1/lookup",
                params={"function": selector, "filter": "true"}, timeout=5.0,
            )
            found = ((resp.json().get("result") or {}).get("function") or {}).get(selector) or []
            if found:
                return found[0].get("name")
        except (httpx.HTTPError, ValueError, AttributeError):
            pass
        try:
            resp = await self.client.get(
                "https://www.4byte.directory/api/v1/signatures/",
                params={"hex_signature": selector, "ordering": "created_at"}, timeout=5.0,
            )
            results = resp.json().get("results") or []
            if results:
                return results[0].get("text_signature")
        except (httpx.HTTPError, ValueError, AttributeError):
            pass
        self.warnings.append(f"Function {selector} is not in the local table and no public signature was found.")
        return None


def _decode_symbol(raw: bytes | None) -> str | None:
    if not raw:
        return None
    try:
        if len(raw) >= 64:
            value = abi_decode(["string"], raw)[0]
        else:
            value = raw[:32].rstrip(b"\0").decode("utf-8")  # bytes32 symbols (old tokens)
    except (ValueError, UnicodeDecodeError):
        return None
    value = "".join(ch for ch in value if ch.isprintable()).strip()
    return value[:24] or None


def _jsonable(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return str(value) if abs(value) > 2**53 else value
    if isinstance(value, list):
        return [_jsonable(v) for v in value]
    return value


def _strip_private(call: dict[str, Any] | None) -> dict[str, Any] | None:
    if not call:
        return call
    call = {k: v for k, v in call.items() if not k.startswith("_")}
    if call.get("inner_calls"):
        call["inner_calls"] = [_strip_private(c) for c in call["inner_calls"]]
    return call


def _walk(call: dict[str, Any] | None):
    if not call:
        return
    yield call
    for inner in call.get("inner_calls") or []:
        yield from _walk(inner)


# ---------------------------------------------------------------- finding the transaction


async def _fetch(rpc: Rpc, tx_hash: str) -> dict[str, Any] | None:
    tx = await rpc.call("eth_getTransactionByHash", [tx_hash])
    return tx if isinstance(tx, dict) else None


async def _find(settings: Settings, client: httpx.AsyncClient, tx_hash: str, chain: str | None):
    keys = [chain] if chain else list(AUTO_ORDER)
    rpcs = {k: Rpc(client, rpc_url(settings, k), settings.tx_rpc_timeout_seconds) for k in keys}
    results = await asyncio.gather(*(_fetch(rpcs[k], tx_hash) for k in keys), return_exceptions=True)
    errors = []
    for key, res in zip(keys, results):
        if isinstance(res, dict):
            return key, rpcs[key], res
        if isinstance(res, Exception):
            errors.append(f"{CHAINS[key].name}: {res}")
    names = [CHAINS[k].name for k in keys]
    where = names[0] if len(names) == 1 else f"{', '.join(names[:-1])} or {names[-1]}"
    if errors and len(errors) == len(keys):
        raise RuntimeError(f"Could not reach the RPC for {where} ({'; '.join(errors)}). Nothing was charged.")
    note = f" ({'; '.join(errors)})" if errors else ""
    raise ValueError(f"Transaction {tx_hash} was not found on {where}{note}. Check the hash and the chain.")


# ---------------------------------------------------------------- main entry


async def explain_transaction(settings: Settings, tx_hash: str, chain: str | None = None) -> dict[str, Any]:
    """Explain one transaction. Returns {"status": "success", "results": {...}}."""
    tx_hash = normalize_hash(tx_hash)
    chain = normalize_chain(chain)
    async with httpx.AsyncClient(headers={"user-agent": "invoka-explain-tx"}) as client:
        key, rpc, tx = await _find(settings, client, tx_hash, chain)
        ch = CHAINS[key]
        ex = Explainer(settings, ch, rpc, client)
        receipt = await rpc.call("eth_getTransactionReceipt", [tx_hash])
        receipt = receipt if isinstance(receipt, dict) else None
        results = await _explain(ex, tx, receipt)
    return {"status": "success", "results": results}


async def _explain(ex: Explainer, tx: dict[str, Any], receipt: dict[str, Any] | None) -> dict[str, Any]:
    ch = ex.chain
    sender = (tx.get("from") or "").lower()
    to = (tx.get("to") or "").lower() or None
    value = _int(tx.get("value")) or 0
    block = _int(tx.get("blockNumber"))
    status = "pending" if receipt is None else ("success" if _int(receipt.get("status")) == 1 else "failed")

    timestamp = _int(tx.get("blockTimestamp"))
    if timestamp is None and block is not None:
        try:
            header = await ex.rpc.call("eth_getBlockByNumber", [hex(block), False])
            timestamp = _int((header or {}).get("timestamp"))
        except RpcError:
            timestamp = None

    call = await ex.decode_call(to, tx.get("input") or "0x")
    logs = (receipt or {}).get("logs") or []

    # Logs: transfers and a few well-known events.
    transfers: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    unknown_logs = 0
    for log in logs:
        topics = [t.lower() for t in log.get("topics") or []]
        addr = (log.get("address") or "").lower()
        data = log.get("data") or "0x"
        word = _int(data[:66]) if len(data) >= 66 else None
        topic0 = topics[0] if topics else None
        if topic0 == EV_TRANSFER and len(topics) == 3 and word is not None:
            transfers.append({"standard": "ERC-20", "token": addr, "from": _topic_addr(topics[1]),
                              "to": _topic_addr(topics[2]), "raw": word})
        elif topic0 == EV_TRANSFER and len(topics) == 4:
            transfers.append({"standard": "ERC-721", "token": addr, "from": _topic_addr(topics[1]),
                              "to": _topic_addr(topics[2]), "token_id": str(int(topics[3], 16))})
        elif topic0 == EV_APPROVAL and len(topics) == 3 and word is not None:
            events.append({"name": "Approval", "address": addr, "owner": _topic_addr(topics[1]),
                           "spender": _topic_addr(topics[2]), "raw": word})
        elif topic0 == EV_DEPOSIT and len(topics) == 2 and word is not None:
            events.append({"name": "Deposit", "address": addr, "who": _topic_addr(topics[1]), "raw": word})
        elif topic0 == EV_WITHDRAWAL and len(topics) == 2 and word is not None:
            events.append({"name": "Withdrawal", "address": addr, "who": _topic_addr(topics[1]), "raw": word})
        elif topic0 == EV_AUTH_USED and len(topics) == 3:
            events.append({"name": "AuthorizationUsed", "address": addr, "authorizer": _topic_addr(topics[1]),
                           "nonce": topics[2]})
        elif topic0 == EV_SWAP_V3 and len(topics) == 3:
            events.append({"name": "Swap", "address": addr, "sender": _topic_addr(topics[1]),
                           "recipient": _topic_addr(topics[2])})
        elif topic0 == EV_APPROVAL_ALL and len(topics) == 3:
            events.append({"name": "ApprovalForAll", "address": addr, "owner": _topic_addr(topics[1]),
                           "operator": _topic_addr(topics[2]), "approved": bool(word)})
        else:
            unknown_logs += 1

    # Which addresses are tokens, which need names.
    token_addrs = {t["token"] for t in transfers} | {
        e["address"] for e in events if e["name"] in ("Approval", "Deposit", "Withdrawal")
    }
    people = {sender, to} | {t["from"] for t in transfers} | {t["to"] for t in transfers}
    for c in _walk(call):
        family = c.get("family")
        tgt = c.get("target")
        if family in ("erc20", "eip3009", "wrap") and tgt:
            token_addrs.add(tgt)
        if family == "swap" and c.get("_values"):
            token_addrs |= _swap_tokens(c)
        if tgt:
            people.add(tgt)
        for arg in c.get("args") or []:
            if arg["type"] == "address" and isinstance(arg["value"], str):
                people.add(arg["value"].lower())
    people.discard("")
    people.discard("0x" + "0" * 40)
    await asyncio.gather(ex.load_tokens({a for a in token_addrs if a}), ex.load_names(people),
                         ex.load_code({a for a in (to, sender) if a}))

    gas_used = _int((receipt or {}).get("gasUsed"))
    price = _int((receipt or {}).get("effectiveGasPrice")) or _int(tx.get("gasPrice"))
    l1_fee = _int((receipt or {}).get("l1Fee")) or 0
    fee = gas_used * price + l1_fee if gas_used is not None and price is not None else None
    created = ((receipt or {}).get("contractAddress") or "").lower() or None

    transaction = {
        "hash": (tx.get("hash") or "").lower(),
        "chain": ch.key,
        "chain_id": ch.chain_id,
        "chain_name": ch.name,
        "explorer_url": f"{ch.explorer}/tx/{(tx.get('hash') or '').lower()}",
        "status": status,
        "block": block,
        "timestamp": datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec="seconds")
        if timestamp else None,
        "from": ex.party(sender),
        "to": ex.party(to),
        "contract_created": ex.party(created),
        "value_wei": str(value),
        "value": f"{fmt_units(value, 18, 8)} ETH",
        "nonce": _int(tx.get("nonce")),
        "gas_used": gas_used,
        "fee_wei": str(fee) if fee is not None else None,
        "fee": f"{fmt_units(fee, 18, 8)} ETH" if fee is not None else None,
        "l1_fee_wei": str(l1_fee) if l1_fee else None,
    }

    transfers_out = [
        {
            "standard": t["standard"],
            "token": {**(ex.tokens.get(t["token"]) or {"address": t["token"], "symbol": short(t["token"])}),
                      "label": ex.labels.get(t["token"])},
            "from": ex.party(t["from"]),
            "to": ex.party(t["to"]),
            **({"amount_raw": str(t["raw"]), "amount": ex.amount(t["token"], t["raw"])} if "raw" in t else
               {"token_id": t["token_id"]}),
            "description": _transfer_sentence(ex, t),
        }
        for t in transfers
    ]
    events_out = [{"name": e["name"], "address": e["address"], "description": _event_sentence(ex, e)} for e in events]

    call_described = _describe_tree(ex, call, value)
    headline = _headline(ex, sender, to, value, status, call, transfers, events, created)
    explanation = _explanation(ex, transaction, call, transfers_out, events_out, unknown_logs, status)

    return {
        "kind": "tx_explanation",
        "headline": headline,
        "explanation": explanation,
        "transaction": transaction,
        "call": _strip_private(call_described),
        "transfers": transfers_out,
        "events": events_out,
        "unknown_log_count": unknown_logs,
        "tokens": list(ex.tokens.values()),
        "warnings": ex.warnings,
    }


def _topic_addr(topic: str) -> str:
    return "0x" + topic[-40:]


def _swap_tokens(call: dict[str, Any]) -> set[str]:
    values = call.get("_values") or []
    name = call.get("name")
    out: set[str] = set()
    if name in ("exactInputSingle", "exactOutputSingle") and values and isinstance(values[0], list):
        out |= {values[0][0].lower(), values[0][1].lower()}
    elif name and name.startswith("swapExact"):
        for v in values:
            if isinstance(v, list) and v and all(isinstance(x, str) for x in v):
                out |= {x.lower() for x in v}
    return out


# ---------------------------------------------------------------- sentences


def _describe_tree(ex: Explainer, call: dict[str, Any] | None, value: int) -> dict[str, Any] | None:
    if not call:
        return None
    call["description"] = _call_sentence(ex, call, value)
    for inner in call.get("inner_calls") or []:
        _describe_tree(ex, inner, 0)
    return call


def _call_sentence(ex: Explainer, call: dict[str, Any], value: int) -> str:
    name, target = call.get("name"), call.get("target")
    values = call.get("_values") or []
    where = ex.who(target)
    if not name:
        return f"Called an unknown function ({call.get('selector')}) on {where}."
    if call.get("source") == "lookup":
        return f"Called {call.get('signature')} on {where} (name from a public signature database, not verified)."
    try:
        if name == "transfer" and call.get("family") == "erc20":
            return f"Send {ex.amount(target, values[1])} to {ex.who(values[0])}."
        if name == "approve":
            return f"Allow {ex.who(values[0])} to spend {ex.amount(target, values[1])}."
        if name == "transferFrom":
            return f"Move {ex.amount(target, values[2])} from {ex.who(values[0])} to {ex.who(values[1])}."
        if call.get("family") == "nft" and name == "safeTransferFrom":
            return f"Transfer NFT #{values[2]} of {where} from {ex.who(values[0])} to {ex.who(values[1])}."
        if name == "setApprovalForAll":
            verb = "Allow" if values[1] else "Stop allowing"
            return f"{verb} {ex.who(values[0])} to move every NFT of {where}."
        if name == "deposit" and call.get("family") == "wrap":
            return f"Wrap {ex.amount(None, value)} into {where}."
        if name == "withdraw" and call.get("family") == "wrap":
            return f"Unwrap {ex.amount(target, values[0])} back to ETH."
        if call.get("family") == "eip3009":
            return (
                f"Move {ex.amount(target, values[2])} from {ex.who(values[0])} to {ex.who(values[1])} "
                f"with a signed authorization (EIP-3009, the way x402 payments settle): "
                f"{ex.who(values[0])} signed, someone else submitted and paid the gas."
            )
        if name in ("exactInputSingle", "exactOutputSingle"):
            p = values[0]
            token_in, token_out, fee = p[0], p[1], p[2]
            pool = f"Uniswap v3 ({fee / 10000:g}% pool)"
            if name == "exactInputSingle":
                amount_in, min_out = p[-3], p[-2]
                return (f"Swap {ex.amount(token_in, amount_in)} for at least {ex.amount(token_out, min_out)} "
                        f"on {pool}, sent to {ex.who(p[3])}.")
            amount_out, max_in = p[-3], p[-2]
            return (f"Buy exactly {ex.amount(token_out, amount_out)} paying at most {ex.amount(token_in, max_in)} "
                    f"on {pool}, sent to {ex.who(p[3])}.")
        if name in ("exactInput", "exactOutput"):
            return f"Multi-hop Uniswap v3 swap through {where}."
        if name.startswith("swapExact"):
            return f"Uniswap v2 style swap through {where}."
        if name == "execute":
            return f"Uniswap Universal Router: run {len(values[0]) // 2 - 1 if isinstance(values[0], str) else '?'} command(s)."
        if name == "refundETH":
            return "Return any unspent ETH to the sender."
        if name.startswith("unwrapWETH9"):
            return "Unwrap the WETH the router holds and send the ETH on."
        if name == "sweepToken":
            return f"Send any {ex.amount(values[0], values[1])}-or-more balance the router holds to {ex.who(values[2])}."
        if call.get("family") == "batch":
            inner = call.get("inner_calls") or []
            return f"Batch of {len(inner)} call(s) through {where}."
        if name == "setText":
            label = dns_decode(values[0]) if call.get("selector") == "0xc7279f88" else f"node {short(values[0])}"
            text = values[2] if len(values[2]) <= 80 else values[2][:77] + "…"
            return f'Set the ENS text record "{values[1]}" of {label} to "{text}".'
        if name in ("setAddr", "setAddress"):
            label = dns_decode(values[0]) if name == "setAddress" else f"node {short(values[0])}"
            return f"Set the ENS address record of {label}."
        if name == "setData":
            return f'Set the ENS data record "{values[1]}" of {dns_decode(values[0])}.'
        if name == "setName":
            return f'Set the ENS primary name to "{values[0]}".'
        if name == "register" and call.get("family") == "ens":
            return f'Register the ENS name "{values[0]}" for {ex.who(values[1])}.'
        if call.get("family") == "erc8004" and name == "register":
            return f"Register an agent identity (ERC-8004) on {where}."
        if name == "setAgentURI":
            return f"Update ERC-8004 agent #{values[0]}'s card URI."
        if name == "setResolver":
            return f"Point a name at the resolver {ex.who(values[1])}."
    except (IndexError, TypeError, ValueError):
        pass
    return f"Call {name} on {where}."


def _transfer_sentence(ex: Explainer, t: dict[str, Any]) -> str:
    zero = "0x" + "0" * 40
    if t["standard"] == "ERC-721":
        what = f"NFT #{t['token_id']} of {ex.who(t['token'])}"
        if t["from"] == zero:
            return f"{what} was minted to {ex.who(t['to'])}."
        return f"{what} moved from {ex.who(t['from'])} to {ex.who(t['to'])}."
    amount = ex.amount(t["token"], t["raw"])
    if t["from"] == zero:
        return f"{amount} was minted to {ex.who(t['to'])}."
    if t["to"] == zero:
        return f"{amount} was burned by {ex.who(t['from'])}."
    return f"{amount} moved from {ex.who(t['from'])} to {ex.who(t['to'])}."


def _event_sentence(ex: Explainer, e: dict[str, Any]) -> str:
    name = e["name"]
    if name == "Approval":
        return f"{ex.who(e['owner'])} allowed {ex.who(e['spender'])} to spend {ex.amount(e['address'], e['raw'])}."
    if name == "Deposit":
        return f"{ex.who(e['who'])} wrapped {fmt_units(e['raw'], 18, 8)} ETH into {ex.who(e['address'])}."
    if name == "Withdrawal":
        return f"{ex.who(e['who'])} unwrapped {fmt_units(e['raw'], 18, 8)} {ex.who(e['address'])} to ETH."
    if name == "AuthorizationUsed":
        return f"{ex.who(e['authorizer'])}'s signed authorization (nonce {short(e['nonce'])}) was used once and can't be replayed."
    if name == "Swap":
        return f"Uniswap v3 pool {short(e['address'])} swapped for {ex.who(e['sender'])}, paying out to {ex.who(e['recipient'])}."
    if name == "ApprovalForAll":
        verb = "allowed" if e.get("approved") else "revoked"
        return f"{ex.who(e['owner'])} {verb} {ex.who(e['operator'])} for every NFT of {ex.who(e['address'])}."
    return name


def _headline(
    ex: Explainer, sender: str, to: str | None, value: int, status: str, call: dict[str, Any] | None,
    transfers: list[dict[str, Any]], events: list[dict[str, Any]], created: str | None,
) -> str:
    who = ex.who(sender)
    chain = ex.chain.name
    if status == "pending":
        prefix = "Pending: "
    elif status == "failed":
        prefix = "Failed (reverted, nothing moved except the fee): "
    else:
        prefix = ""
    calls = list(_walk(call))
    families = {c.get("family") for c in calls}

    if created:
        return f"{prefix}{who} deployed a new contract at {ex.who(created)} on {chain}."

    auth = next((c for c in calls if c.get("family") == "eip3009" and c.get("_values")), None)
    if auth:
        v = auth["_values"]
        return (f"{prefix}{ex.who(v[0])} paid {ex.amount(auth.get('target'), v[2])} to {ex.who(v[1])} on {chain} "
                f"with a signed authorization (EIP-3009, as x402 payments settle); {who} relayed it and paid the gas.")

    if "swap" in families:
        recipients = {sender}
        for c in calls:
            values = c.get("_values") or []
            if c.get("name") in ("exactInputSingle", "exactOutputSingle") and values:
                recipients.add(str(values[0][3]).lower())
        got = [t for t in transfers if t.get("raw") is not None and t["to"] in recipients]
        paid = [t for t in transfers if t.get("raw") is not None and t["from"] in recipients]
        gave = ex.amount(paid[0]["token"], paid[0]["raw"]) if paid else None
        deposit = next((e for e in events if e["name"] == "Deposit"), None)
        if not gave and deposit:
            gave = ex.amount(None, deposit["raw"])
        elif not gave and value:
            gave = ex.amount(None, value)
        received = ex.amount(got[-1]["token"], got[-1]["raw"]) if got else None
        if gave and received:
            return f"{prefix}{who} swapped {gave} for {received} on Uniswap ({chain})."
        return f"{prefix}{who} made a Uniswap swap on {chain}."

    if call and call.get("family") == "erc20" and call.get("_values"):
        v, token = call["_values"], call.get("target")
        if call["name"] == "transfer":
            return f"{prefix}{who} sent {ex.amount(token, v[1])} to {ex.who(v[0])} on {chain}."
        if call["name"] == "approve":
            return f"{prefix}{who} allowed {ex.who(v[0])} to spend {ex.amount(token, v[1])} on {chain}."
        return f"{prefix}{who} moved {ex.amount(token, v[2])} from {ex.who(v[0])} to {ex.who(v[1])} on {chain}."

    if call and call.get("family") == "wrap" and call.get("name") == "deposit":
        return f"{prefix}{who} wrapped {ex.amount(None, value)} into WETH on {chain}."

    ens_calls = [c for c in calls if c.get("family") == "ens"]
    if ens_calls:
        first = _call_sentence(ex, ens_calls[0], 0).rstrip(".")
        more = f" (and {len(ens_calls) - 1} more ENS change{'s' if len(ens_calls) > 2 else ''})" if len(ens_calls) > 1 else ""
        return f"{prefix}{who} updated ENS on {chain}: {first[0].lower() + first[1:]}{more}."

    if not call:
        if value:
            return f"{prefix}{who} sent {ex.amount(None, value)} to {ex.who(to)} on {chain}."
        return f"{prefix}{who} sent an empty transaction to {ex.who(to)} on {chain}."

    if call.get("name"):
        moved = [t for t in transfers if t.get("raw") is not None]
        tail = f"; {len(moved)} token transfer(s) followed" if moved else ""
        return f"{prefix}{who} called {call['name']} on {ex.who(to)} ({chain}){tail}."
    return f"{prefix}{who} called an unrecognized function on {ex.who(to)} ({chain})."


def _explanation(
    ex: Explainer, tx: dict[str, Any], call: dict[str, Any] | None, transfers: list[dict[str, Any]],
    events: list[dict[str, Any]], unknown_logs: int, status: str,
) -> list[str]:
    lines = []
    when = f" at {tx['timestamp'].replace('T', ' ').replace('+00:00', ' UTC')}" if tx.get("timestamp") else ""
    if status == "pending":
        lines.append(f"Status: pending on {tx['chain_name']}; it has not been included in a block yet.")
    else:
        word = "Succeeded" if status == "success" else "Failed (reverted)"
        lines.append(f"Status: {word} in block {tx['block']} on {tx['chain_name']}{when}.")
    lines.append(f"From: {_party_line(tx['from'])}.")
    if tx.get("to"):
        kind = " (contract)" if tx["to"].get("is_contract") else (" (account)" if tx["to"].get("is_contract") is False else "")
        lines.append(f"To: {_party_line(tx['to'])}{kind}.")
    elif tx.get("contract_created"):
        lines.append(f"Created contract: {_party_line(tx['contract_created'])}.")
    if call:
        lines.append(f"What it asked for: {call.get('description')}")
        for inner in call.get("inner_calls") or []:
            lines.append(f"  • {inner.get('description')}")
    if int(tx.get("value_wei") or 0):
        lines.append(f"ETH sent with it: {tx['value']}.")
    if tx.get("fee"):
        l1 = " (including the L1 data fee)" if tx.get("l1_fee_wei") else ""
        lines.append(f"Fee paid by the sender: {tx['fee']}{l1}.")
    if transfers:
        lines.append("Tokens that moved:")
        lines.extend(f"  • {t['description']}" for t in transfers)
    elif status == "success":
        lines.append("No token transfers were logged.")
    for e in events:
        lines.append(f"Event: {e['description']}")
    if unknown_logs:
        lines.append(f"{unknown_logs} other event(s) were logged that this service does not decode.")
    return lines


def _party_line(p: dict[str, Any] | None) -> str:
    if not p:
        return "—"
    name = p.get("ens") or p.get("label")
    if p.get("role"):
        return f"{name} ({p['address']}, {p['role']})" if name else f"{p['address']} ({p['role']})"
    return f"{name} ({p['address']})" if name else p["address"]


# ---------------------------------------------------------------- summary for reports


def summarize_tx(results: dict[str, Any]) -> dict[str, Any]:
    tx = results.get("transaction") or {}
    ai = results.get("ai_summary") or {}
    return {
        "headline": results.get("headline"),
        "chain": tx.get("chain"),
        "tx_hash": tx.get("hash"),
        "status": tx.get("status"),
        "explorer_url": tx.get("explorer_url"),
        "from": (tx.get("from") or {}).get("display"),
        "to": (tx.get("to") or {}).get("display"),
        "function": (results.get("call") or {}).get("name"),
        "fee": tx.get("fee"),
        "transfers": [t.get("description") for t in results.get("transfers") or []][:10],
        "explanation": results.get("explanation"),
        "ai_summary": ai.get("text"),
        "warnings": results.get("warnings") or [],
    }
