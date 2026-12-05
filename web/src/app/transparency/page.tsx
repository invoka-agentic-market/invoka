import { formatEther, formatUnits } from "viem";
import { getSponsorPlan } from "@/lib/sponsor-plan";

export const dynamic = "force-dynamic";

const explorer = "https://sepolia.basescan.org";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const decisions = {
  "await-ens": "Waiting for the published ENS records",
  "await-quote": "Waiting for a live funding quote",
  "over-budget": "Quote exceeds the buyer’s budget",
  propose: "Ready: the live price fits the agent's budget",
};
const particleStatus = {
  "setup-required": "Governed account setup pending",
  "unverified-account": "Configured account failed verification",
  "evidence-required": "Account verified. Its transactions are not linked yet.",
  "receipts-verified": "The agent's request and the refused attempts are verified",
};

export default async function Transparency() {
  const { ens, quote, uniswap, particle, decision } = await getSponsorPlan();
  const onEns = ens.services.filter((s) => s.onEns);
  const matching = onEns.filter((s) => s.codeMatches);
  const ensOk = onEns.length > 0 && matching.length === onEns.length;
  const swap = uniswap.swap;
  const lifecycle = Boolean(particle?.approval && particle.request?.status === "COMPLETED");
  const glance: { id: string; name: string; ok: boolean; text: string }[] = [
    {
      id: "ens",
      name: "ENS",
      ok: ensOk,
      text: onEns.length === 0
        ? "No services found on ENS right now."
        : ensOk
          ? `All ${onEns.length} services are found by their ENS names, and their code records match this deployment.`
          : `${onEns.length} services are found by their ENS names; ${matching.length} of ${onEns.length} code records match this deployment.`,
    },
    {
      id: "uniswap",
      name: "Uniswap",
      ok: Boolean(swap),
      text: swap
        ? `The buyer agent's swap is verified on chain (${formatUnits(BigInt(swap.tokenOutUnits), 6)} USDC for ${Number(formatEther(BigInt(swap.ethInWei))).toFixed(6)} ETH).`
        : quote ? "Live quote works. No swap recorded yet." : "Live quote unavailable right now.",
    },
    {
      id: "bloxchain",
      name: "Bloxchain",
      ok: lifecycle || particle?.status === "receipts-verified",
      text: !particle ? "Base Sepolia reads unavailable right now."
        : lifecycle ? "Full lifecycle verified: the agent asks, others are refused, the owner approves."
          : particleStatus[particle.status],
    },
  ];
  return (
    <main className="mx-auto max-w-5xl space-y-8 px-4 py-8 sm:px-8 sm:py-12">
      <header className="space-y-3">
        <a href="/" className="text-sm text-blue-300 hover:underline">← Invoka</a>
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Transparency</h1>
        <p className="max-w-2xl text-sm leading-relaxed text-gray-300">
          Everything the buyer agent does is public and checkable: how it finds a service, gets the money to pay,
          pays, and what it is allowed to spend. This page reads it live from Ethereum Sepolia and Base Sepolia.
        </p>
      </header>
      <section className="space-y-3" aria-label="At a glance">
        <p className="text-sm text-gray-300">
          In one paid run: <span className="text-sky-300">ENS</span> finds and checks the service →{" "}
          <span className="text-pink-300">Uniswap</span> gets the USDC if the agent is short →{" "}
          <span className="text-blue-300">x402</span> pays →{" "}
          <span className="text-violet-300">Bloxchain</span> governs the ETH the agent may ask for.
        </p>
        <div className="grid gap-3 md:grid-cols-3">
          {glance.map((g) => (
            <a key={g.id} href={`#${g.id}`} className="flex gap-3 rounded-xl border border-gray-800 bg-gray-900 p-4 hover:border-gray-600">
              <span className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${g.ok ? "bg-emerald-400" : "bg-amber-400"}`} aria-hidden />
              <span>
                <span className="block text-sm font-semibold">{g.name} <span className={`text-xs font-normal ${g.ok ? "text-emerald-300" : "text-amber-300"}`}>{g.ok ? "verified" : "pending"}</span></span>
                <span className="block text-xs leading-relaxed text-gray-400">{g.text}</span>
              </span>
            </a>
          ))}
        </div>
      </section>
      <section className="rounded-xl border border-blue-900 bg-blue-950/40 p-5" aria-label="Purchase check">
        <div className="text-xs font-semibold uppercase tracking-wide text-blue-300">Purchase check</div>
        <p className="mt-1 text-lg font-semibold">{decisions[decision]}</p>
      </section>
      <section id="ens" className="scroll-mt-6 space-y-4 rounded-xl border border-gray-800 bg-gray-900 p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-semibold">ENS · Services and agents</h2>
          <span className="text-xs text-gray-400">
            Read live from {ens.chain ?? "Ethereum Sepolia"} under <span className="font-mono text-blue-200">{ens.parent}</span>
          </span>
        </div>
        <p className="text-sm text-gray-300">
          The buyer agent finds each service by its ENS name. Price, payee, endpoints and a hash of the analysis code
          are ENS records, so the agent checks them before it pays.
        </p>
        {ens.services.length === 0 ? (
          <p className="text-sm text-amber-300">The service list could not be read right now.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-gray-400">
                <tr className="border-b border-gray-800">
                  <th className="py-2 pr-4 font-medium">Service</th>
                  <th className="py-2 pr-4 font-medium">Price</th>
                  <th className="py-2 pr-4 font-medium">Paid to</th>
                  <th className="py-2 pr-4 font-medium">Code on ENS</th>
                  <th className="py-2 pr-4 font-medium">Runs</th>
                  <th className="py-2 font-medium">Endpoints</th>
                </tr>
              </thead>
              <tbody>
                {ens.services.map((s) => (
                  <tr key={s.name} className="border-b border-gray-800/60 align-top last:border-0">
                    <td className="py-2.5 pr-4">
                      <div className="break-all font-mono text-blue-200">{s.name}</div>
                      <div className="text-xs text-gray-400">{s.title}</div>
                    </td>
                    <td className="py-2.5 pr-4 text-gray-200">{s.price ?? "free"}</td>
                    <td className="py-2.5 pr-4">
                      {s.payTo
                        ? <a href={`${explorer}/address/${s.payTo}`} className="font-mono text-blue-300 hover:underline">{short(s.payTo)}</a>
                        : <span className="text-gray-500">–</span>}
                    </td>
                    <td className="py-2.5 pr-4">
                      {!s.onEns ? <span className="text-amber-300">not on ENS</span>
                        : s.codeMatches ? <span className="text-emerald-300">matches</span>
                          : s.codeMatches === false ? <span className="text-amber-300">update pending</span>
                            : <span className="text-gray-400">not checkable</span>}
                    </td>
                    <td className="py-2.5 pr-4 text-gray-200">{s.runs ?? "–"}</td>
                    <td className="py-2.5">
                      <div className="flex flex-wrap gap-2 text-xs">
                        {s.links.web && <a href={s.links.web} className="rounded border border-gray-700 px-1.5 py-0.5 text-blue-300 hover:border-gray-500">Web</a>}
                        {s.links.mcp && <a href={s.links.mcp} className="rounded border border-gray-700 px-1.5 py-0.5 text-blue-300 hover:border-gray-500">MCP</a>}
                        {s.links.a2a && <a href={s.links.a2a} className="rounded border border-gray-700 px-1.5 py-0.5 text-blue-300 hover:border-gray-500">A2A</a>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {onEns.length > 0 && !ensOk && (
          <p className="text-xs text-amber-300">
            “Update pending”: the analysis code running now changed after its hash was put on ENS. Publishing the
            new hash to ENS makes them match again; until then the app marks these services “code changed”.
          </p>
        )}
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border border-gray-800 bg-gray-950/40 p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-sky-300">House buyer agent</div>
            <p className="mt-1 break-all font-mono text-sm text-blue-200">{ens.agent.name}</p>
            {ens.agent.description && <p className="mt-1 text-sm text-gray-300">{ens.agent.description}</p>}
            {ens.agent.lastPurchase?.service ? (
              <p className="mt-2 text-sm text-gray-300">
                Last purchase, written by the agent on its own name: {ens.agent.lastPurchase.amount} for{" "}
                <span className="font-mono">{ens.agent.lastPurchase.service}</span>
                {ens.agent.lastPurchase.at ? ` on ${ens.agent.lastPurchase.at.slice(0, 16).replace("T", " ")} UTC` : ""}.{" "}
                {ens.agent.lastPurchase.tx && /^0x[0-9a-fA-F]{64}$/.test(ens.agent.lastPurchase.tx) && (
                  <a href={`${explorer}/tx/${ens.agent.lastPurchase.tx}`} className="text-blue-300 hover:underline">Payment tx</a>
                )}
              </p>
            ) : (
              <p className="mt-2 text-sm text-gray-400">No purchase recorded on its name yet.</p>
            )}
          </div>
          <div className="rounded-lg border border-gray-800 bg-gray-950/40 p-3">
            <div className="text-xs font-semibold uppercase tracking-wide text-sky-300">Your own agent</div>
            <p className="mt-1 break-all font-mono text-sm text-blue-200">yourname.{ens.userAgents.namespace}</p>
            <p className="mt-1 text-sm text-gray-300">
              Each signed-in user can create an agent with its own ENS name, owned by the user&apos;s wallet. It pays for
              runs up to its spending limit and records each purchase on its own name.
            </p>
            {!ens.userAgents.enabled && <p className="mt-1 text-xs text-amber-300">Not turned on for this deployment yet.</p>}
          </div>
        </div>
      </section>
      <div className="grid gap-4 md:grid-cols-2">
        <section id="uniswap" className="scroll-mt-6 space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5">
          <h2 className="font-semibold">Uniswap · Funding swap</h2>
          <p className="text-sm text-gray-300">
            {uniswap.funding === "off"
              ? "Funding swaps are off: the agent pays only from the USDC it holds."
              : uniswap.funding === "swap"
                ? "Before each payment the agent buys exactly the price in USDC with ETH (exact output)."
                : "If the agent is short of USDC, it buys exactly the missing amount with ETH before paying (exact output)."}
          </p>
          {swap ? (
            <div className="space-y-1 rounded-lg border border-pink-900 bg-pink-950/30 p-3">
              <div className="text-xs font-semibold uppercase tracking-wide text-pink-300">Swap verified on chain</div>
              <p className="text-sm text-gray-200">
                {swap.byAgent ? "The buyer agent" : "A wallet"} paid {formatEther(BigInt(swap.ethInWei))} ETH for exactly{" "}
                {formatUnits(BigInt(swap.tokenOutUnits), 6)} USDC through SwapRouter02 (v3 pool, {swap.fee / 10000}% fee),
                block {swap.block}.
              </p>
              <div className="flex flex-wrap gap-3 text-sm text-pink-300">
                <a href={`${explorer}/tx/${swap.hash}`} className="hover:underline">Swap tx on Basescan</a>
                <a href={`${explorer}/address/${swap.pool}`} className="hover:underline">Pool</a>
              </div>
            </div>
          ) : uniswap.swapUnverified ? (
            <p className="text-sm text-amber-300">The recorded swap could not be verified on chain right now.</p>
          ) : null}
          {quote ? (
            <>
              <p className="text-sm text-gray-300">
                {formatUnits(BigInt(quote.testUsdcUnits), 6)} USDC costs {formatEther(BigInt(quote.wethWei))} WETH.
              </p>
              <p className="text-sm text-gray-300">
                The quote {quote.withinBudget ? "fits" : "exceeds"} the {formatEther(BigInt(quote.capWei))} WETH cap before gas.
              </p>
              <div className="flex flex-wrap gap-3 text-sm text-blue-300">
                <a href={`${explorer}/block/${quote.block}`} className="hover:underline">Block {quote.block}</a>
                <a href={`${explorer}/address/${quote.pool}`} className="hover:underline">Base Sepolia pool</a>
              </div>
            </>
          ) : <p className="text-sm text-gray-300">A live Base Sepolia quote is temporarily unavailable.</p>}
          {uniswap.tradingApi.quote ? (
            <p className="text-sm text-gray-300">
              Uniswap Trading API, same purchase: {formatEther(BigInt(uniswap.tradingApi.quote.amountIn))} ETH
              {uniswap.tradingApi.quote.routeString ? ` (${uniswap.tradingApi.quote.routeString})` : ""}.
            </p>
          ) : uniswap.tradingApi.configured ? (
            <p className="text-sm text-gray-400">Uniswap Trading API quote unavailable right now.</p>
          ) : null}
        </section>
        <section id="bloxchain" className="scroll-mt-6 space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5">
          <h2 className="font-semibold">Bloxchain · Spending rules</h2>
          <p className="text-sm text-gray-300">
            {!particle ? "Base Sepolia verification is temporarily unavailable."
              : lifecycle ? "Full lifecycle verified: request, refusals, owner approval, payout"
                : particleStatus[particle.status]}
          </p>
          {particle?.factoryLive && (
            <a href={`${explorer}/address/${particle.factory}`} className="inline-block text-sm text-blue-300 hover:underline">Official Bloxchain factory</a>
          )}
          {particle?.account && (
            <a href={`${explorer}/address/${particle.account}`} className="block text-sm text-blue-300 hover:underline">Governed account</a>
          )}
          {particle?.governance && (
            <p className="text-sm text-gray-300">
              {particle.policy
                ? <>Agent policy, read from the account: role <span className="font-mono">{particle.policy.role}</span> ({particle.policy.wallets.length} wallet{particle.policy.wallets.length === 1 ? "" : "s"}) may only{" "}
                  {particle.policy.grants.every((g) => g.actions.length === 1 && g.actions[0] === "EXECUTE_TIME_DELAY_REQUEST") ? "request" : "act"} on{" "}
                  {particle.policy.grants.map((g) => g.function).join(" and ")}. </>
                : "The buyer agent’s role can only request a native-ETH top-up. "}
              The owner approves, alone after the {particle.governance.timeLockSec / 3600}-hour timelock or at once by signing an approval the broadcaster relays.
            </p>
          )}
          {particle?.allowed && particle.rejected && (
            <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-300">
              <li>
                Agent requests {particle.request ? formatEther(BigInt(particle.request.valueWei)) : ""} ETH to itself (ledger #{particle.allowed.ledgerId}).{" "}
                <a href={`${explorer}/tx/${particle.allowed.hash}`} className="text-blue-300 hover:underline">Tx</a>
              </li>
              <li>
                A wallet with no role sends the identical request: refused, NoPermission.{" "}
                <a href={`${explorer}/tx/${particle.rejected.hash}`} className="text-blue-300 hover:underline">Tx</a>
              </li>
              {particle.selfApproval && (
                <li>
                  The agent tries to approve its own request: refused, NoPermission.{" "}
                  <a href={`${explorer}/tx/${particle.selfApproval.hash}`} className="text-blue-300 hover:underline">Tx</a>
                </li>
              )}
              <li>
                {particle.approval
                  ? <>The owner approves{particle.approval.method === "signed" ? " by signature; the broadcaster relays it" : " after the timelock"}.{" "}
                    <a href={`${explorer}/tx/${particle.approval.hash}`} className="text-blue-300 hover:underline">Tx</a></>
                  : particle.request?.status === "PENDING"
                    ? `Waiting for the owner (direct approval from ${new Date(particle.request.releaseTime * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC).`
                    : `Owner decision: ${particle.request?.status ?? "unknown"}.`}
              </li>
              {particle.request?.status === "COMPLETED" && (
                <li>Executed: the account paid {formatEther(BigInt(particle.request.valueWei))} ETH to the agent (ledger status COMPLETED).</li>
              )}
            </ol>
          )}
          {particle?.openRequests && particle.openRequests.length > 0 && (
            <div className="text-sm text-gray-300">
              <p>Open requests:</p>
              <ul className="list-disc pl-5">
                {particle.openRequests.map((r) => (
                  <li key={r.ledgerId}>
                    #{r.ledgerId}: {formatEther(BigInt(r.valueWei))} ETH to {r.payee.slice(0, 8)}…, waiting for the owner (direct from{" "}
                    {new Date(r.releaseTime * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC)
                  </li>
                ))}
              </ul>
              <a href="/approvals" className="text-blue-300 hover:underline">Open approvals →</a>
            </div>
          )}
          {particle?.account && (
            <p className="text-sm text-gray-300">
              {particle.agentTopUp.enabled
                ? `In the app: when the agent holds under ${formatEther(BigInt(particle.agentTopUp.belowWei))} ETH after a run, it files a ${formatEther(BigInt(particle.agentTopUp.valueWei))} ETH request here and waits for the owner.`
                : "Top-up requests from the agent are turned off."}
            </p>
          )}
        </section>
      </div>
      <footer className="flex flex-wrap gap-4 text-sm">
        <a className="text-blue-300 hover:underline" href="/transparency">Refresh</a>
        <a className="text-blue-300 hover:underline" href="/api/transparency">Raw data (JSON)</a>
      </footer>
    </main>
  );
}
