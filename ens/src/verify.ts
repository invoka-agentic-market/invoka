/**
 * End-to-end proof for each agent name, from the chain and the live site only:
 *   name → ENSv2 registry and resolver → records → live endpoints → code hash
 *        → ERC-8004 identity (ENSIP-25, both directions) → payment (ENSIP-31, x402 receipt)
 */
import { encodeFunctionData, getAddress, zeroAddress, type Hex } from "viem";
import { a2aQuote, jsonRpcUrl } from "./a2a.js";
import { ethRegistryAbi, identityRegistryAbi, permissionedResolverAbi, universalResolverAbi, userRegistryAbi } from "./abis.js";
import {
  AGENTS_KEY,
  BASE_SEPOLIA,
  USDC_BASE_SEPOLIA,
  checkPurchase,
  decodeAgentUri,
  localCodeHash,
  type Fleet,
} from "./agents.js";
import { CODE_KEY, ERC8004_SEPOLIA, PAYMENT_KEY, PRICE_KEY, SEPOLIA_V2, explorerTx, publicClient } from "./config.js";
import { loadDeployment } from "./plan.js";
import type { RecordSet } from "./publish.js";
import {
  LAST_PURCHASE_KEY,
  PAYMENT_PREFERENCE_KEY,
  agentRegistrationKey,
  dnsEncode,
  evmCoinType,
  parseInteropList,
  readProfile,
} from "./v2.js";

const encodeSetText = (key: string) =>
  encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: ["0x", key, ""] });

async function httpCheck(url: string, init?: RequestInit): Promise<{ ok: boolean; detail: string; body: string }> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const body = await res.text();
    return { ok: res.ok, detail: `HTTP ${res.status}`, body };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err), body: "" };
  }
}

const mcpInitialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "invoka-ens-verify", version: "1" } },
});

export async function verify(f: Fleet, only: string[]): Promise<void> {
  const deployment = loadDeployment(f.parent);
  const ids = deployment.erc8004?.agents ?? {};
  const names = only.length ? only.map((n) => n.toLowerCase()) : f.names;
  let failed = 0;
  let total = 0;
  const check = (ok: boolean, label: string, detail = "") => {
    total++;
    if (!ok) failed++;
    console.log(`  ${ok ? "✓" : "✗"} ${label}${detail ? `  (${detail})` : ""}`);
  };

  // ---- the parent and the live site
  console.log(`\n${f.parent}`);
  const subregistry = getAddress(
    await publicClient.readContract({ address: getAddress(SEPOLIA_V2.ethRegistry), abi: ethRegistryAbi, functionName: "getSubregistry", args: [f.label] }),
  );
  check(subregistry !== zeroAddress, "agents are subnames in the parent's own ENSv2 registry", subregistry);
  const site = (await readProfile(f.parent, { kind: "text", key: "url" })).replace(/\/+$/, "");
  const published = await httpCheck(`${site}/ens/records`);
  let recordSet: RecordSet | null = null;
  try {
    recordSet = JSON.parse(published.body) as RecordSet;
  } catch {
    /* reported below */
  }
  check(Boolean(recordSet), `the live site publishes its record set`, `${site}/ens/records, ${published.detail}`);
  const codeHash = localCodeHash();

  for (const name of names) {
    console.log(`\n${name}`);
    const label = name.split(".")[0];
    const isService = f.services.includes(name);
    const isAgent = f.agents.includes(name);
    if (!isService && !isAgent) {
      check(false, `${name} is listed in ${f.parent}'s services or ${AGENTS_KEY}`);
      continue;
    }
    const addr = f.addr[name];

    // 1. name: its own entry in the subname registry, same resolver as the parent
    const [resolver, , offset] = await publicClient.readContract({
      address: getAddress(SEPOLIA_V2.universalResolver),
      abi: universalResolverAbi,
      functionName: "findResolver",
      args: [dnsEncode(name)],
    });
    const owner = await publicClient.readContract({ address: subregistry, abi: userRegistryAbi, functionName: "findOwner", args: [label] });
    check(offset === 0n && getAddress(resolver) === f.resolver, "registered ENSv2 name with its own resolver entry", resolver);
    check(getAddress(owner) === addr, "the name is owned by the wallet it resolves to", addr);

    // 2. records: the chain holds exactly what the live API publishes
    const want = [...(recordSet?.services ?? []), ...(recordSet?.agents ?? [])].find((s) => s.name === name);
    if (want) {
      const keys = Object.keys(want.records);
      const values = await Promise.all(keys.map((key) => readProfile(name, { kind: "text", key })));
      const differ = keys.filter((k, i) => values[i] !== want.records[k]);
      check(differ.length === 0, `${keys.length} records on chain match the live site`, differ.length ? `differ: ${differ.join(", ")}` : "");
    } else {
      check(false, "the live site publishes this name");
    }

    // 3. endpoints answer
    for (const key of ["agent-endpoint[web]", "agent-endpoint[mcp]", "agent-endpoint[a2a]"]) {
      const url = await readProfile(name, { kind: "text", key });
      if (!url) continue;
      if (key === "agent-endpoint[a2a]") {
        // The agent card names this ENS name, and its A2A endpoint quotes the price ENS publishes.
        try {
          const { card, result } = await a2aQuote(url);
          const quoted = (result.message?.parts.find((p) => p.data)?.data ?? {}) as { price?: string | null };
          const price = await readProfile(name, { kind: "text", key: PRICE_KEY });
          check(card.name === name && (quoted.price ?? "") === price, "A2A agent card and quote match ENS", `${jsonRpcUrl(card)}, ${quoted.price ?? "free"}`);
        } catch (err) {
          check(false, "A2A agent card and quote match ENS", err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      const res =
        key === "agent-endpoint[mcp]"
          ? await httpCheck(url, {
              method: "POST",
              headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
              body: mcpInitialize,
            })
          : await httpCheck(url);
      const ok = res.ok && (key !== "agent-endpoint[mcp]" || res.body.includes("serverInfo"));
      check(ok, `${key} answers`, `${url}, ${res.detail}`);
    }

    // 4. the published code hash is the code in this checkout
    if (isService) {
      const record = await readProfile(name, { kind: "text", key: CODE_KEY });
      if (codeHash) check(record === codeHash, `${CODE_KEY} matches api/app in this checkout`, record.slice(0, 16));
      else check(Boolean(record), `${CODE_KEY} is published`, record.slice(0, 16));
    }

    // 5. ERC-8004 identity, linked both ways (ENSIP-25)
    const id = ids[name];
    if (id === undefined) {
      check(false, "has an ERC-8004 identity in ens/deployments/sepolia.json");
    } else {
      const link = await readProfile(name, { kind: "text", key: agentRegistrationKey(id) });
      check(link === "1", `ENS → ERC-8004: agent-registration[…][${id}] = 1`);
      const registry = getAddress(ERC8004_SEPOLIA.identityRegistry);
      const [uri, nftOwner, wallet] = await Promise.all([
        publicClient.readContract({ address: registry, abi: identityRegistryAbi, functionName: "tokenURI", args: [BigInt(id)] }),
        publicClient.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [BigInt(id)] }),
        publicClient.readContract({ address: registry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [BigInt(id)] }),
      ]);
      const file = decodeAgentUri(uri);
      const back =
        file?.name === name &&
        file.services.some((s) => s.name === "ENS" && s.endpoint === name) &&
        file.registrations.some((r) => r.agentId === id);
      check(Boolean(back), `ERC-8004 → ENS: agent #${id}'s registration file names ${name}`);
      check(getAddress(nftOwner) === f.owner, `agent #${id} is held by the parent's owner`, nftOwner);
      check(getAddress(wallet) === addr, `agent #${id}'s wallet is the name's address`, wallet);
    }

    // 6. payment
    if (isService) {
      const [pref, payee, payment, price] = await Promise.all([
        readProfile(name, { kind: "data", key: PAYMENT_PREFERENCE_KEY }),
        readProfile(name, { kind: "addr", coinType: evmCoinType(BASE_SEPOLIA) }),
        readProfile(name, { kind: "text", key: PAYMENT_KEY }),
        readProfile(name, { kind: "text", key: PRICE_KEY }),
      ]);
      const entries = pref ? parseInteropList(pref as Hex) : null;
      check(
        Boolean(entries?.some((e) => e.chainId === BigInt(BASE_SEPOLIA) && e.address === USDC_BASE_SEPOLIA)),
        "ENSIP-31 payment preference: USDC on Base Sepolia",
        pref,
      );
      check(payee === addr, "ENSIP-11 Base Sepolia address is the payee", payee);
      let x402: { network?: string; token?: string } = {};
      try {
        x402 = JSON.parse(payment);
      } catch {
        /* reported below */
      }
      check(
        x402.network === `eip155:${BASE_SEPOLIA}` && x402.token === USDC_BASE_SEPOLIA,
        `${PAYMENT_KEY} (x402) agrees with the preference`,
        `${price}`,
      );
    }
    if (isAgent) {
      const raw = await readProfile(name, { kind: "text", key: LAST_PURCHASE_KEY });
      let purchase: { service?: string; tx?: Hex } = {};
      try {
        purchase = JSON.parse(raw);
      } catch {
        /* reported below */
      }
      if (purchase.service && purchase.tx) {
        const { problems } = await checkPurchase(f, purchase.service, purchase.tx);
        check(problems.length === 0, `last purchase is a real x402 payment at the ENS price`, problems.join("; ") || `${purchase.service}, https://sepolia.basescan.org/tx/${purchase.tx}`);
      } else {
        check(false, `${LAST_PURCHASE_KEY} holds a purchase`);
      }
      const roles = async (key: string) => {
        const setter = await publicClient.readContract({
          address: f.resolver,
          abi: permissionedResolverAbi,
          functionName: "decodeSetter",
          args: [encodeSetText(key)],
        });
        return publicClient.readContract({ address: f.resolver, abi: permissionedResolverAbi, functionName: "hasRoles", args: [setter[1], setter[2], addr] });
      };
      const [own, price] = await Promise.all([roles(LAST_PURCHASE_KEY), roles(PRICE_KEY)]);
      check(own && !price, `the agent's key may set ${LAST_PURCHASE_KEY} and nothing else we checked`, `price: ${price}`);
    }
  }

  const sent = deployment.txs.filter((t) => t.status === "success").length;
  console.log(`\n${failed === 0 ? `✓ all ${total} checks passed` : `✗ ${failed} of ${total} checks failed`}  (${sent} transactions in ens/deployments/sepolia.json, e.g. ${explorerTx(deployment.txs[0]?.hash ?? "")})`);
  if (failed) process.exitCode = 1;
}
