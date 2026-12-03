"use client";

import { useCallback, useEffect, useState } from "react";
import { formatUnits } from "viem";
import { createSiweMessage } from "viem/siwe";
import { sepolia } from "wagmi/chains";
import {
  useConnect,
  useConnection,
  useDisconnect,
  usePublicClient,
  useReadContract,
  useSignMessage,
  useSwitchChain,
  useWriteContract,
} from "wagmi";
import { friendlyError } from "@/components/ui";
import { erc20Abi } from "@/lib/wagmi";

export const PAYMENT_TOKEN = (process.env.NEXT_PUBLIC_PAYMENT_TOKEN ||
  "0x240b0316Df57887DBBE58b586508b19e633a14aa") as `0x${string}`;
const DECIMALS = 6;

export interface Session {
  address: `0x${string}`;
  ensName: string | null;
}

const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Connect wallet, sign in (SIWE), show USDC balance, mint test USDC. */
export function WalletBar({
  onSession,
  refreshKey,
  showFunding = true,
}: {
  onSession: (s: Session | null) => void;
  refreshKey: number;
  showFunding?: boolean;
}) {
  const { address, isConnected, chainId } = useConnection();
  const { connectAsync, connectors } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const { signMessageAsync } = useSignMessage();
  const { switchChainAsync } = useSwitchChain();
  const { writeContractAsync } = useWriteContract();
  const publicClient = usePublicClient({ chainId: sepolia.id });
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: balance, refetch } = useReadContract({
    address: PAYMENT_TOKEN,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: sepolia.id,
    query: { enabled: showFunding && Boolean(address) },
  });

  const loadSession = useCallback(async () => {
    const res = await fetch("/api/auth/me", { cache: "no-store" });
    const data = (await res.json()) as { address: `0x${string}` | null; ensName?: string | null };
    const s = data.address ? { address: data.address, ensName: data.ensName ?? null } : null;
    setSession(s);
    onSession(s);
  }, [onSession]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  useEffect(() => {
    if (showFunding && address) void refetch();
  }, [address, showFunding, refreshKey, refetch]);

  const signedInHere = Boolean(session && address && session.address === address.toLowerCase());

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  };

  const connect = () =>
    run("Connecting…", async () => {
      const connector = connectors[0];
      if (!connector) throw new Error("No browser wallet found. Install MetaMask.");
      await connectAsync({ connector, chainId: sepolia.id });
    });

  const signIn = () =>
    run("Check your wallet…", async () => {
      if (!address) return;
      if (chainId !== sepolia.id) await switchChainAsync({ chainId: sepolia.id });
      const { nonce } = (await (await fetch("/api/auth/nonce", { cache: "no-store" })).json()) as {
        nonce: string;
      };
      const message = createSiweMessage({
        address,
        chainId: sepolia.id,
        domain: window.location.host,
        nonce,
        uri: window.location.origin,
        version: "1",
        statement: "Sign in to Invoka.",
      });
      const signature = await signMessageAsync({ message });
      const res = await fetch("/api/auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, signature }),
      });
      if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? "Sign-in failed.");
      await loadSession();
    });

  const signOut = () =>
    run("Signing out…", async () => {
      await fetch("/api/auth/logout", { method: "POST" });
      await disconnectAsync();
      await loadSession();
    });

  const mint = () =>
    run("Minting…", async () => {
      if (!address) return;
      if (chainId !== sepolia.id) await switchChainAsync({ chainId: sepolia.id });
      const hash = await writeContractAsync({
        address: PAYMENT_TOKEN,
        abi: erc20Abi,
        functionName: "mint",
        args: [address, BigInt(100) * BigInt(10) ** BigInt(DECIMALS)],
        chainId: sepolia.id,
      });
      await publicClient?.waitForTransactionReceipt({ hash });
      await refetch();
    });

  return (
    <div className="flex flex-col items-end gap-1 text-xs">
      <div className="flex items-center gap-2">
        {!isConnected ? (
          <button type="button" onClick={connect} disabled={!!busy} className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold disabled:opacity-60">
            {busy ?? "Connect wallet"}
          </button>
        ) : !signedInHere ? (
          <button type="button" onClick={signIn} disabled={!!busy} className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold disabled:opacity-60">
            {busy ?? `Sign in as ${shortAddr(address!)}`}
          </button>
        ) : (
          <>
            <span className="px-2 py-1 rounded-lg bg-gray-900 border border-gray-800 text-gray-200">
              {session?.ensName ?? shortAddr(address!)}
            </span>
            {showFunding && (
              <>
                <span className="text-gray-400">
                  {balance !== undefined ? `${formatUnits(balance, DECIMALS)} USDC` : "… USDC"}
                </span>
                <button type="button" onClick={mint} disabled={!!busy} className="text-blue-400 hover:text-blue-300 disabled:opacity-60">
                  {busy === "Minting…" ? busy : "Get 100 test USDC"}
                </button>
              </>
            )}
            <button type="button" onClick={signOut} disabled={!!busy} className="text-gray-500 hover:text-red-400">
              Sign out
            </button>
          </>
        )}
      </div>
      {error && <span className="text-red-400 max-w-sm text-right">{error}</span>}
    </div>
  );
}
