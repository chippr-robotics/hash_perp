import { createConfig, http, injected } from "wagmi";
import { chain } from "./chains";

// Injected wallets only. wagmi discovers every EIP-6963 provider on the page and adds a connector
// for each; `injected()` is the fallback for wallets that only set window.ethereum.
export const wagmiConfig = createConfig({
  chains: [chain],
  connectors: [injected()],
  transports: { [chain.id]: http() },
  pollingInterval: 5_000,
  multiInjectedProviderDiscovery: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
