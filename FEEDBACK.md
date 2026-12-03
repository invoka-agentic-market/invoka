# Uniswap developer feedback

Invoka uses Uniswap v3 as a funding preflight for an agent buying a GC-MS analysis. The buyer asks how much WETH it needs to acquire a fixed 0.50 test USDC and compares the answer with its assigned budget. The integration uses a read-only contract quote and reports the pool and block behind the decision.

We used the unified official deployment registry to locate the Base Sepolia QuoterV2. The Base-specific v3 guide lists the factory and router, while the quoter address lives in the unified feed. A linked exact-output testnet example that includes the factory lookup, QuoterV2 address, token addresses, fee tiers and base units would shorten the implementation. Including the block number in quote examples would also make agent decision evidence easier to reproduce.

The code is in [sponsor-chain.ts](web/src/lib/sponsor-chain.ts) and the public view is at [Invoka on Vercel](https://invoka-agentic-market.vercel.app/sponsors). Submit this file through the [Uniswap feedback form](https://developers.uniswap.org/hackathon-feedback) as part of the prize entry.
