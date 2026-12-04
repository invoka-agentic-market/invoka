import { formatEther, formatUnits } from "viem";
import { getSponsorPlan } from "@/lib/sponsor-plan";

export const dynamic = "force-dynamic";

const explorer = "https://sepolia.basescan.org";
const decisions = {
  "await-ens": "Waiting for the published ENS records",
  "await-quote": "Waiting for a live funding quote",
  "over-budget": "Quote exceeds the buyer’s budget",
  propose: "The testnet quote fits the sample budget",
};
const particleStatus = {
  "setup-required": "Governed account setup pending",
  "unverified-account": "Configured account failed verification",
  "evidence-required": "Account verified. Transaction evidence pending.",
  "receipts-verified": "Allowed request and permission rejection verified",
};

export default async function SponsorStatus() {
  const { service, quote, uniswap, particle, decision } = await getSponsorPlan();
  const swap = uniswap.swap;
  return (
    <main className="mx-auto max-w-5xl space-y-8 px-4 py-8 sm:px-8 sm:py-12">
      <header className="space-y-3">
        <a href="/" className="text-sm text-blue-300 hover:underline">← Invoka</a>
        <h1 className="text-3xl font-bold tracking-tight sm:text-4xl">Sponsor integration status</h1>
        <p className="max-w-2xl text-sm leading-relaxed text-gray-300">
          Testnet evidence for ENS discovery, Uniswap funding swaps and ParticleCS governance.
        </p>
      </header>
      <section className="rounded-xl border border-blue-900 bg-blue-950/40 p-5" aria-label="Purchasing integration status">
        <div className="text-xs font-semibold uppercase tracking-wide text-blue-300">Purchasing integration status</div>
        <p className="mt-1 text-lg font-semibold">{decisions[decision]}</p>
      </section>
      <div className="grid gap-4 md:grid-cols-3">
        <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5">
          <h2 className="font-semibold">ENS · Service discovery</h2>
          <p className="break-all font-mono text-sm text-blue-200">{service?.name ?? "Service unavailable"}</p>
          <p className="text-sm text-gray-300">
            {service?.source === "ens" && service.codeMatches
              ? "The published ENS records and analysis code hash match."
              : "Waiting for the live ENS records to match this deployment."}
          </p>
        </section>
        <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5">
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
            <p className="text-sm text-amber-300">The recorded swap (UNISWAP_SWAP_TX) could not be verified on chain right now.</p>
          ) : null}
          {quote ? (
            <>
              <p className="text-sm text-gray-300">
                {formatUnits(BigInt(quote.testUsdcUnits), 6)} test USDC costs {formatEther(BigInt(quote.wethWei))} WETH.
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
        <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900 p-5">
          <h2 className="font-semibold">ParticleCS · Governance evidence</h2>
          <p className="text-sm text-gray-300">{particle ? particleStatus[particle.status] : "Base Sepolia verification is temporarily unavailable."}</p>
          {particle?.factoryLive && (
            <a href={`${explorer}/address/${particle.factory}`} className="inline-block text-sm text-blue-300 hover:underline">Official Bloxchain factory</a>
          )}
          {particle?.account && (
            <a href={`${explorer}/address/${particle.account}`} className="block text-sm text-blue-300 hover:underline">Governed account</a>
          )}
          {particle?.governance && (
            <p className="text-sm text-gray-300">
              The buyer agent&rsquo;s role can only request a native-ETH top-up. The owner approves it, alone after the{" "}
              {particle.governance.timeLockSec / 3600}-hour timelock or at once by signing an approval the broadcaster relays.
            </p>
          )}
          {particle?.request && (
            <p className="text-sm text-gray-300">
              Request #{particle.request.ledgerId}: {formatEther(BigInt(particle.request.valueWei))} ETH to the agent.{" "}
              {particle.request.status === "PENDING"
                ? `Waiting for the owner (direct approval from ${new Date(particle.request.releaseTime * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC).`
                : particle.request.status === "COMPLETED" ? "Approved by the owner and paid." : `Status: ${particle.request.status}.`}
            </p>
          )}
          {particle?.allowed && particle.rejected && (
            <div className="flex flex-wrap gap-3 text-sm text-blue-300">
              <a href={`${explorer}/tx/${particle.allowed.hash}`} className="hover:underline">Allowed request</a>
              <a href={`${explorer}/tx/${particle.rejected.hash}`} className="hover:underline">Rejected request (NoPermission)</a>
              {particle.selfApproval && (
                <a href={`${explorer}/tx/${particle.selfApproval.hash}`} className="hover:underline">Agent self-approval rejected</a>
              )}
            </div>
          )}
        </section>
      </div>
      <footer className="flex flex-wrap gap-4 text-sm">
        <a className="text-blue-300 hover:underline" href="/sponsors">Refresh chain reads</a>
        <a className="text-blue-300 hover:underline" href="/api/sponsors">View evidence JSON</a>
      </footer>
    </main>
  );
}
