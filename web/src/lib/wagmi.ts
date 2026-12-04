import { createConfig, http, injected } from "wagmi";
import { baseSepolia, sepolia } from "wagmi/chains";

/** Browser wallet (MetaMask or any injected wallet): Sepolia for sign-in, Base Sepolia to sign approvals. */
export const wagmiConfig = createConfig({
  chains: [sepolia, baseSepolia],
  connectors: [injected()],
  transports: { [sepolia.id]: http(), [baseSepolia.id]: http() },
  ssr: true,
});

export const erc20Abi = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    // Test USDC on Sepolia lets anyone mint.
    type: "function",
    name: "mint",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
] as const;
