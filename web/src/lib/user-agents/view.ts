/** What the app may show about a user's agent. Never includes the key. Server-only. */
import { userAgentState } from "@/lib/buyer";
import { ensAppUrl } from "@/lib/user-agents/ens";
import { balances } from "@/lib/user-agents/wallet";

export interface AgentView {
  name: string;
  label: string;
  address: `0x${string}`;
  owner: `0x${string}`;
  /** Registered on ENS to the owner: the agent pays for this wallet's runs. */
  ready: boolean;
  nameVerified: boolean;
  maxPerRun: string;
  lastPurchase: string | null;
  usdcUnits: string | null;
  ethWei: string | null;
  ensApp: string;
  explorer: string;
  createdAt: string;
}

export async function agentView(wallet: string): Promise<AgentView | null> {
  const state = await userAgentState(wallet);
  if (!state) return null;
  const { record } = state;
  const b = await balances(record.address);
  return {
    name: record.name,
    label: record.label,
    address: record.address,
    owner: record.owner,
    ready: state.ready,
    nameVerified: state.nameVerified,
    maxPerRun: state.maxPerRun,
    lastPurchase: state.lastPurchase,
    usdcUnits: b.usdcUnits === null ? null : b.usdcUnits.toString(),
    ethWei: b.ethWei === null ? null : b.ethWei.toString(),
    ensApp: ensAppUrl(record.name),
    explorer: `https://sepolia.basescan.org/address/${record.address}`,
    createdAt: record.createdAt,
  };
}
