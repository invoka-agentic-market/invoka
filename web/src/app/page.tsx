import { CATEGORY_CHART } from "@/components/MockCharts";
import { CATEGORIES, categoryLabel } from "@/lib/catalog";

const STEPS = [
  {
    n: "1",
    title: "Find",
    tech: "ENS",
    tone: "text-sky-300 border-sky-800 bg-sky-500/10",
    text: "Every analysis has its own name, like gcms-profile.labagents.eth. Your agent reads the price, the payee and the code fingerprint from it, and checks them before paying.",
  },
  {
    n: "2",
    title: "Fund",
    tech: "Uniswap",
    tone: "text-pink-300 border-pink-800 bg-pink-500/10",
    text: "If the agent is short of USDC, it buys exactly the amount it needs with ETH, within a fixed cap. No manual top-ups.",
  },
  {
    n: "3",
    title: "Pay",
    tech: "x402",
    tone: "text-blue-300 border-blue-800 bg-blue-500/10",
    text: "It pays per run with a signed USDC payment: no subscription, no wallet pop-up. If the run fails, nothing is charged.",
  },
  {
    n: "4",
    title: "Stay in budget",
    tech: "Bloxchain",
    tone: "text-violet-300 border-violet-800 bg-violet-500/10",
    text: "The agent can ask the lab's account for more funds, but only the owner can approve. The rule is enforced on chain, not by trust.",
  },
];

export default function Home() {
  const gcms = CATEGORY_CHART["lab-gcms"];
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-gray-800/80 bg-gray-950/85 backdrop-blur">
        <nav className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3">
          <a href="/" className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500 to-emerald-400 font-bold text-gray-950">i</span>
            <span className="text-base font-bold text-white">Invoka</span>
          </a>
          <div className="flex items-center gap-5 text-sm">
            <a href="#analyses" className="hidden text-gray-300 hover:text-white sm:inline">Analyses</a>
            <a href="#how" className="hidden text-gray-300 hover:text-white sm:inline">How it works</a>
            <a href="/transparency" className="hidden text-gray-300 hover:text-white sm:inline">Transparency</a>
            <a href="/app" className="rounded-lg bg-blue-600 px-3.5 py-1.5 font-semibold text-white hover:bg-blue-500">Open the app</a>
          </div>
        </nav>
      </header>

      <main>
        {/* Hero */}
        <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-14 md:grid-cols-2 md:py-20">
          <div className="space-y-6">
            <p className="text-xs font-semibold uppercase tracking-widest text-emerald-300">Analyses on demand</p>
            <h1 className="text-4xl font-bold leading-tight tracking-tight text-white sm:text-5xl">
              Send your data.
              <br />
              Get a report you can verify.
            </h1>
            <p className="max-w-xl text-base leading-relaxed text-gray-300">
              Invoka is a marketplace of analysis services, from lab chemistry to forecasting. Your AI agent finds the
              right service, pays for each run in USDC and brings back a report with a public receipt.
            </p>
            <div className="flex flex-wrap gap-3">
              <a href="/app" className="rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-500">
                Run an analysis
              </a>
              <a href="#analyses" className="rounded-xl border border-gray-700 px-5 py-3 text-sm font-semibold text-gray-200 hover:border-gray-500">
                See what we analyze
              </a>
            </div>
            <dl className="grid max-w-md grid-cols-3 gap-4 pt-2 text-sm">
              <div>
                <dt className="text-gray-500">Pay per run</dt>
                <dd className="font-semibold text-white">from 0.50 USDC</dd>
              </div>
              <div>
                <dt className="text-gray-500">Failed run</dt>
                <dd className="font-semibold text-white">not charged</dd>
              </div>
              <div>
                <dt className="text-gray-500">Every report</dt>
                <dd className="font-semibold text-white">SHA-256 hashed</dd>
              </div>
            </dl>
          </div>
          <div className="rounded-2xl border border-gray-800 bg-gray-900/80 p-5 shadow-2xl shadow-blue-950/40">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <div className="text-xs text-gray-500">Report · Lab · GC-MS</div>
                <div className="text-sm font-semibold text-white">Essential oil sample, profile</div>
              </div>
              <span className="rounded-full border border-emerald-800 bg-emerald-950/50 px-2 py-0.5 text-[11px] text-emerald-200">paid · 0.50 USDC</span>
            </div>
            {gcms()}
            <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
              <div className="rounded-lg bg-gray-950/60 p-2"><div className="text-gray-500">Peaks</div><div className="font-semibold text-white">8</div></div>
              <div className="rounded-lg bg-gray-950/60 p-2"><div className="text-gray-500">Identified</div><div className="font-semibold text-white">3</div></div>
              <div className="rounded-lg bg-gray-950/60 p-2"><div className="text-gray-500">Run time</div><div className="font-semibold text-white">14 s</div></div>
            </div>
            <p className="mt-3 text-[11px] text-gray-500">Illustration with example data.</p>
          </div>
        </section>

        {/* Analyses */}
        <section id="analyses" className="scroll-mt-16 border-t border-gray-900 bg-gray-950">
          <div className="mx-auto max-w-6xl space-y-8 px-4 py-16">
            <div className="max-w-2xl space-y-2">
              <h2 className="text-3xl font-bold tracking-tight text-white">What we analyze</h2>
              <p className="text-gray-400">
                Analyses are grouped in families. Each family has several services, and new ones are added as their
                scripts are ready.
              </p>
            </div>
            <div className="grid gap-5 md:grid-cols-3">
              {CATEGORIES.map((c) => {
                const Chart = CATEGORY_CHART[c.id];
                const live = c.status === "live";
                return (
                  <article key={c.id} className="flex flex-col rounded-2xl border border-gray-800 bg-gray-900/70 p-5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold uppercase tracking-wide text-gray-400">{categoryLabel(c)}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] ${
                          live ? "border-emerald-800 bg-emerald-950/50 text-emerald-200" : "border-gray-700 text-gray-400"
                        }`}
                      >
                        {live ? "Available" : "Coming soon"}
                      </span>
                    </div>
                    <div className="my-4 rounded-xl bg-gray-950/60 p-2">{Chart && <Chart />}</div>
                    <p className="text-sm text-gray-200">{c.summary}</p>
                    <ul className="mt-3 flex-1 space-y-1.5 text-sm text-gray-400">
                      {c.outputs.map((o) => (
                        <li key={o} className="flex gap-2">
                          <span className="text-gray-600">—</span>
                          {o}
                        </li>
                      ))}
                    </ul>
                    {live ? (
                      <a href="/app" className="mt-5 rounded-lg bg-blue-600 px-4 py-2 text-center text-sm font-semibold text-white hover:bg-blue-500">
                        Run {c.name}
                      </a>
                    ) : (
                      <span className="mt-5 rounded-lg border border-gray-800 px-4 py-2 text-center text-sm text-gray-500">In preparation</span>
                    )}
                  </article>
                );
              })}
            </div>
            <p className="text-xs text-gray-500">Charts show example data, to illustrate what each report contains.</p>
          </div>
        </section>

        {/* How it works */}
        <section id="how" className="scroll-mt-16 border-t border-gray-900">
          <div className="mx-auto max-w-6xl space-y-8 px-4 py-16">
            <div className="max-w-2xl space-y-2">
              <h2 className="text-3xl font-bold tracking-tight text-white">How a run works</h2>
              <p className="text-gray-400">
                You choose the analysis and upload your files. Your agent does the rest, and every step leaves a
                record anyone can check.
              </p>
            </div>
            <ol className="grid gap-4 md:grid-cols-4">
              {STEPS.map((s) => (
                <li key={s.n} className="rounded-2xl border border-gray-800 bg-gray-900/70 p-5">
                  <div className="flex items-center justify-between">
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-gray-800 text-sm font-semibold text-white">{s.n}</span>
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${s.tone}`}>{s.tech}</span>
                  </div>
                  <h3 className="mt-4 font-semibold text-white">{s.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-gray-400">{s.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* For agents + trust */}
        <section className="border-t border-gray-900">
          <div className="mx-auto grid max-w-6xl gap-5 px-4 py-16 md:grid-cols-2">
            <div className="rounded-2xl border border-gray-800 bg-gray-900/70 p-6">
              <h3 className="text-lg font-semibold text-white">Built for AI agents</h3>
              <p className="mt-2 text-sm leading-relaxed text-gray-400">
                Any agent can discover the services by name and call them over MCP or A2A, then pay per run. People
                use the same services through the web app.
              </p>
            </div>
            <div className="rounded-2xl border border-gray-800 bg-gray-900/70 p-6">
              <h3 className="text-lg font-semibold text-white">Nothing to take on trust</h3>
              <p className="mt-2 text-sm leading-relaxed text-gray-400">
                Prices, payees, payments and spending rules are public. The Transparency page checks them live.
              </p>
              <a href="/transparency" className="mt-3 inline-block text-sm text-blue-300 hover:underline">Open Transparency →</a>
            </div>
          </div>
        </section>

        {/* Final call */}
        <section className="border-t border-gray-900">
          <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-5 px-4 py-14 md:flex-row md:items-center">
            <div>
              <h2 className="text-2xl font-bold text-white">Ready to try it?</h2>
              <p className="mt-1 text-gray-400">Sign in with your wallet and run your first GC-MS analysis.</p>
            </div>
            <a href="/app" className="rounded-xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white hover:bg-blue-500">Open the app</a>
          </div>
        </section>
      </main>

      <footer className="border-t border-gray-900">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-6 text-xs text-gray-500">
          <span>© 2026 Invoka · MIT licensed</span>
          <span>Runs on the Ethereum Sepolia and Base Sepolia test networks.</span>
        </div>
      </footer>
    </div>
  );
}
