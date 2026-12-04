"use client";

import { useCallback, useEffect, useState } from "react";
import { createSiweMessage } from "viem/siwe";
import { sepolia } from "wagmi/chains";
import { useConnect, useConnection, useDisconnect, useSignMessage, useSwitchChain } from "wagmi";
import { friendlyError } from "@/components/ui";

export interface Session {
  address: `0x${string}`;
  ensName: string | null;
}

const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Sign in with Ethereum, only to identify the user: their analyses are saved
 * under this address. Payments are made by the buyer agent, not this wallet.
 */
export function WalletBar({ onSession }: { onSession: (s: Session | null) => void }) {
  const { address, isConnected, chainId } = useConnection();
  const { connectAsync, connectors } = useConnect();
  const { disconnectAsync } = useDisconnect();
  const { signMessageAsync } = useSignMessage();
  const { switchChainAsync } = useSwitchChain();
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
