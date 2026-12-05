"""Application configuration loaded from environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


def _csv(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


@dataclass(frozen=True)
class Settings:
    port: int = 8000
    # Public base URL of this API. It is what gets written into ENS records.
    public_url: str = "http://localhost:8000"
    # ENS name that owns the service subnames, e.g. "invoka.eth".
    ens_parent_name: str = "invoka.eth"
    ens_chain: str = "sepolia"
    reports_dir: Path = Path("data/reports")
    demo_only: bool = False
    hosted_demo: bool = False
    demo_storage_prefix: str = "preview"
    # Extra Host headers accepted by the MCP endpoint (localhost is always allowed).
    mcp_allowed_hosts: list[str] = field(default_factory=list)
    max_download_mb: int = 500
    mona_api_url: str = "https://mona.fiehnlab.ucdavis.edu/rest/similarity/search"
    mona_min_similarity: int = 500
    mona_max_peaks: int = 50
    mona_concurrency: int = 5
    mona_timeout_seconds: float = 10.0
    # Local spectral library search (app/library.py). Hits below this NIST-style match
    # score (0-1000) are not reported. MONA_ONLINE=1 also asks MoNA's online search for
    # peaks the local library could not identify (off by default: MoNA can be slow or down).
    library_min_score: int = 700
    mona_online: bool = False
    default_noise_threshold_percent: float = 2.5
    # x402 payments. Enabled when payee_address is set; otherwise runs are free.
    # ENS lives on Ethereum Sepolia; payments settle on Base Sepolia through the
    # x402 facilitator (the payer signs, the facilitator pays the gas).
    payee_address: str = ""
    payment_network: str = "eip155:84532"
    payment_token: str = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
    payment_token_name: str = "USDC"
    payment_token_version: str = "2"
    payment_symbol: str = "USDC"
    payment_decimals: int = 6
    facilitator_url: str = "https://x402.org/facilitator"
    # Facilitators to try, in order, when the main one is down or cannot send the transfer
    # (on Dec 3, 2026 x402.org's only Base Sepolia wallet ran out of gas and every settle failed).
    facilitator_fallback_urls: tuple[str, ...] = ("https://facilitator.payai.network",)
    # The buyer agent that pays services for users (its own ENS subname).
    buyer_agent_address: str = ""
    buyer_agent_label: str = "concierge"
    buyer_agent_max_per_run: str = "2.00"
    # Public URL of the web app (the buyer agent's human-facing endpoint).
    web_url: str = ""
    payments_dir: Path = Path("data/payments")
    # AI-written reports. Any OpenAI-compatible chat API works (Gemini, Groq, OpenRouter, Ollama...).
    ai_api_url: str = "https://generativelanguage.googleapis.com/v1beta/openai"
    ai_api_key: str = ""
    ai_model: str = ""
    # Optional deep-reasoning model for AI reports (e.g. Nebius Token Factory).
    reasoning_api_url: str = "https://api.tokenfactory.nebius.com/v1"
    reasoning_api_key: str = ""
    reasoning_model: str = ""
    internal_api_secret: str = ""
    # PubChem (gcms-identify only): names, formulas and structures for library matches, and
    # exact-mass candidates for unmatched peaks of high-resolution runs. PUBCHEM_LOOKUPS=0 turns it off.
    pubchem_lookups: bool = True
    pubchem_timeout_seconds: float = 8.0
    pubchem_max_mass_peaks: int = 10
    pubchem_budget_seconds: float = 30.0
    # explain-tx: JSON-RPC per chain (ETHEREUM_RPC_URL, BASE_RPC_URL, SEPOLIA_RPC_URL,
    # BASE_SEPOLIA_RPC_URL; public endpoints when unset), a public signature lookup for
    # selectors the local table does not know, ENS primary names and an AI summary on top.
    tx_rpc_urls: dict[str, str] = field(default_factory=dict)
    tx_rpc_timeout_seconds: float = 10.0
    tx_signature_lookup: bool = True
    tx_ens_names: bool = True
    tx_ai_summary: bool = True

    @property
    def chain_id(self) -> int:
        return int(self.payment_network.split(":", 1)[1])

    @property
    def payments_enabled(self) -> bool:
        return bool(self.payee_address) and not self.demo_only

    @property
    def ai_enabled(self) -> bool:
        return bool(self.ai_api_key and self.ai_model)

    @property
    def ai_providers(self) -> dict[str, tuple[str, str, str]]:
        """Report modes that are configured: mode -> (api url, api key, model)."""
        providers = {
            "standard": (self.ai_api_url, self.ai_api_key, self.ai_model),
            "deep": (self.reasoning_api_url, self.reasoning_api_key, self.reasoning_model),
        }
        return {mode: p for mode, p in providers.items() if p[1] and p[2]}


def get_settings() -> Settings:
    hosted = os.getenv("VERCEL") == "1"
    production = os.getenv("VERCEL_ENV") == "production"
    hostname = (
        os.getenv("VERCEL_PROJECT_PRODUCTION_URL") if production else os.getenv("VERCEL_URL")
    )
    public_url = os.getenv("PUBLIC_URL") or (f"https://{hostname}" if hosted and hostname else "http://localhost:8000")
    return Settings(
        port=int(os.getenv("PORT", "8000")),
        public_url=public_url.rstrip("/"),
        ens_parent_name=os.getenv("ENS_PARENT_NAME", "invoka.eth").strip().lower(),
        ens_chain=os.getenv("ENS_CHAIN", "sepolia"),
        reports_dir=Path(os.getenv("REPORTS_DIR", "data/reports")),
        # Demo mode (bundled sample only, no payments) is opt-in, also on Vercel.
        demo_only=os.getenv("INVOKA_DEMO_ONLY") == "1",
        hosted_demo=hosted,
        demo_storage_prefix="production" if production else "preview",
        mcp_allowed_hosts=_csv(os.getenv("MCP_ALLOWED_HOSTS", "")),
        max_download_mb=int(os.getenv("MAX_DOWNLOAD_MB", "500")),
        mona_api_url=os.getenv(
            "MONA_API_URL", "https://mona.fiehnlab.ucdavis.edu/rest/similarity/search"
        ),
        mona_min_similarity=int(os.getenv("MONA_MIN_SIMILARITY", "500")),
        mona_max_peaks=int(os.getenv("MONA_MAX_PEAKS", "50")),
        mona_concurrency=int(os.getenv("MONA_CONCURRENCY", "5")),
        mona_timeout_seconds=float(os.getenv("MONA_TIMEOUT_SECONDS", "10.0")),
        library_min_score=int(os.getenv("LIBRARY_MIN_SCORE", "700")),
        mona_online=os.getenv("MONA_ONLINE", "").strip().lower() in ("1", "true", "yes"),
        default_noise_threshold_percent=float(
            os.getenv("DEFAULT_NOISE_THRESHOLD_PERCENT", "2.5")
        ),
        payee_address=os.getenv("PAYEE_ADDRESS", "").strip(),
        payment_network=os.getenv("PAYMENT_NETWORK", "eip155:84532").strip(),
        payment_token=os.getenv(
            "PAYMENT_TOKEN", "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
        ).strip(),
        payment_token_name=os.getenv("PAYMENT_TOKEN_NAME", "USDC"),
        payment_token_version=os.getenv("PAYMENT_TOKEN_VERSION", "2"),
        payment_symbol=os.getenv("PAYMENT_SYMBOL", "USDC"),
        payment_decimals=int(os.getenv("PAYMENT_DECIMALS", "6")),
        facilitator_url=os.getenv("FACILITATOR_URL", "https://x402.org/facilitator").rstrip("/"),
        facilitator_fallback_urls=tuple(
            u.strip().rstrip("/")
            for u in os.getenv("FACILITATOR_FALLBACK_URLS", "https://facilitator.payai.network").split(",")
            if u.strip()
        ),
        buyer_agent_address=os.getenv("BUYER_AGENT_ADDRESS", "").strip(),
        buyer_agent_label=os.getenv("BUYER_AGENT_LABEL", "concierge").strip().lower(),
        buyer_agent_max_per_run=os.getenv("BUYER_AGENT_MAX_PER_RUN", "2.00"),
        web_url=os.getenv("WEB_URL", "").rstrip("/"),
        payments_dir=Path(os.getenv("PAYMENTS_DIR", "data/payments")),
        ai_api_url=os.getenv(
            "AI_API_URL", "https://generativelanguage.googleapis.com/v1beta/openai"
        ).rstrip("/"),
        ai_api_key=os.getenv("AI_API_KEY", "").strip(),
        ai_model=os.getenv("AI_MODEL", "").strip(),
        reasoning_api_url=os.getenv("NEBIUS_API_URL", "https://api.tokenfactory.nebius.com/v1").strip().rstrip("/"),
        reasoning_api_key=os.getenv("NEBIUS_API_KEY", "").strip(),
        reasoning_model=os.getenv("NEBIUS_MODEL", "").strip(),
        internal_api_secret=os.getenv("INVOKA_INTERNAL_API_SECRET", ""),
        pubchem_lookups=os.getenv("PUBCHEM_LOOKUPS", "1").strip() != "0",
        tx_rpc_urls={
            key: url.strip()
            for key, env in (("ethereum", "ETHEREUM_RPC_URL"), ("base", "BASE_RPC_URL"),
                             ("sepolia", "SEPOLIA_RPC_URL"), ("base-sepolia", "BASE_SEPOLIA_RPC_URL"))
            if (url := os.getenv(env, "")).strip()
        },
        tx_rpc_timeout_seconds=float(os.getenv("TX_RPC_TIMEOUT_SECONDS", "10")),
        tx_signature_lookup=os.getenv("TX_SIGNATURE_LOOKUP", "1").strip() != "0",
        tx_ens_names=os.getenv("TX_ENS_NAMES", "1").strip() != "0",
        tx_ai_summary=os.getenv("TX_AI_SUMMARY", "1").strip() != "0",
    )
