/** Result of the explain-tx service (api/app/txexplain.py). */

export interface TxParty {
  address: string;
  /** ENS primary name, when the address has one. */
  ens: string | null;
  /** Well-known contract or this marketplace's own address. */
  label: string | null;
  role?: string | null;
  display: string;
  is_contract?: boolean;
}

export interface TxCall {
  selector: string;
  target: string | null;
  /** "known": local ABI table; "lookup": public signature database (unverified); "none". */
  source: "known" | "lookup" | "none";
  name: string | null;
  signature?: string | null;
  family?: string;
  args: { name: string; type: string; value: unknown }[];
  description?: string;
  inner_calls?: TxCall[];
  decode_error?: string;
}

export interface TxTransfer {
  standard: "ERC-20" | "ERC-721";
  token: { address: string; symbol?: string; decimals?: number | null; label?: string | null };
  from: TxParty;
  to: TxParty;
  amount?: string;
  amount_raw?: string;
  token_id?: string;
  description: string;
}

export interface TxExplanation {
  kind: "tx_explanation";
  headline: string;
  explanation: string[];
  transaction: {
    hash: string;
    chain: string;
    chain_id: number;
    chain_name: string;
    explorer_url: string;
    status: "success" | "failed" | "pending";
    block: number | null;
    timestamp: string | null;
    from: TxParty;
    to: TxParty | null;
    contract_created: TxParty | null;
    value: string;
    value_wei: string;
    nonce: number | null;
    gas_used: number | null;
    fee: string | null;
    fee_wei: string | null;
    l1_fee_wei: string | null;
  };
  call: TxCall | null;
  transfers: TxTransfer[];
  events: { name: string; address: string; description: string }[];
  unknown_log_count: number;
  warnings: string[];
  ai_summary: { model: string; text: string | null; error?: string } | null;
}

export interface TxExplainApiResponse {
  status: string;
  results: TxExplanation;
}

export function isTxExplain(value: unknown): value is TxExplainApiResponse {
  return (value as TxExplainApiResponse | null)?.results?.kind === "tx_explanation";
}

/** Chains explain-tx reads, in the order its form shows them. */
export const TX_CHAINS = [
  { key: "", name: "Find it (all chains)" },
  { key: "base-sepolia", name: "Base Sepolia" },
  { key: "sepolia", name: "Sepolia" },
  { key: "base", name: "Base" },
  { key: "ethereum", name: "Ethereum" },
] as const;

/** Real transactions to try: this marketplace's own agent at work. */
export const TX_EXAMPLES = [
  {
    label: "Agent buys USDC on Uniswap",
    hash: "0x4779ae8c84da78d5250a0fd0eaf5c2746dfc42c24bcc5048b9d9032bfd837616",
    chain: "base-sepolia",
  },
  {
    label: "Agent pays a service (x402)",
    hash: "0x0681530c91156c0f16b98de833e63e3bb8ba76e5b5fa2d2f52418989856afdd5",
    chain: "base-sepolia",
  },
] as const;

export const TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;
