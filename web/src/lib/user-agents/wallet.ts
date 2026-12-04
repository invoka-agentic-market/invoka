/**
 * Base Sepolia side of a user's agent: balances, and Withdraw (all USDC, then the remaining ETH,
 * back to the owner's wallet). Server-only; signs with the agent's key in memory.
 */
import { createPublicClient, createWalletClient, erc20Abi, fallback, http, type Address, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { publicActionsL2 } from "viem/op-stack";
import { withAgentLock } from "@/lib/agent-lock";

export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const RECEIPT_TIMEOUT_MS = 90_000;
const explorer = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;

const transport = fallback([
  http(process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org", { timeout: 15_000 }),
  http("https://base-sepolia-rpc.publicnode.com", { timeout: 15_000 }),
]);
const client = createPublicClient({ chain: baseSepolia, transport }).extend(publicActionsL2());

export async function balances(address: Address): Promise<{ usdcUnits: bigint | null; ethWei: bigint | null }> {
  const [usdcUnits, ethWei] = await Promise.all([
    client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] }).catch(() => null),
    client.getBalance({ address }).catch(() => null),
  ]);
  return { usdcUnits, ethWei };
}

export interface WithdrawTx {
  asset: "USDC" | "ETH";
  amount: string;
  hash: Hex;
  link: string;
}

/**
 * Send everything the agent holds on Base Sepolia to `owner`: USDC first, then ETH minus the gas of
 * that last transfer (and Base's L1 data fee, with a margin). A little ETH dust can stay behind.
 */
export function withdrawAll(agent: PrivateKeyAccount, owner: Address): Promise<WithdrawTx[]> {
  return withAgentLock(agent.address, async () => {
    const wallet = createWalletClient({ account: agent, chain: baseSepolia, transport });
    const txs: WithdrawTx[] = [];
    const usdc = await client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
    if (usdc > BigInt(0)) {
      const { request } = await client.simulateContract({
        account: agent, address: USDC, abi: erc20Abi, functionName: "transfer", args: [owner, usdc],
      });
      const hash = await wallet.writeContract(request);
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      if (receipt.status !== "success") throw new Error(`The USDC transfer reverted (${explorer(hash)}).`);
      txs.push({ asset: "USDC", amount: usdc.toString(), hash, link: explorer(hash) });
    }

    const balance = await client.getBalance({ address: agent.address });
    const fees = await client.estimateFeesPerGas();
    const gas = BigInt(21_000);
    const l2 = gas * fees.maxFeePerGas;
    const l1 = await client.estimateL1Fee({ account: agent, to: owner, value: balance, chain: baseSepolia }).catch(() => BigInt(0));
    // Twice the L1 fee estimate plus a fixed margin: the fee moves with L1 between estimate and inclusion.
    const reserve = l2 + l1 * BigInt(2) + BigInt(1_000_000_000);
    if (balance > reserve) {
      const value = balance - reserve;
      const hash = await wallet.sendTransaction({
        to: owner, value, gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      if (receipt.status !== "success") throw new Error(`The ETH transfer reverted (${explorer(hash)}).`);
      txs.push({ asset: "ETH", amount: value.toString(), hash, link: explorer(hash) });
    }
    return txs;
  });
}
