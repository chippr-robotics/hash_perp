import { useEffect, useRef, useState, type ReactNode } from "react";
import { useConnect, useConnection, useConnectors, useDisconnect, useSwitchChain } from "wagmi";
import { chain, explorerUrl, isLocal } from "../config/chains";
import { shorten } from "../lib/format";
import { Button, cn } from "./ui";

export type Tab = "desk" | "mechanics";

export function Header({ tab, onTab }: { tab: Tab; onTab: (tab: Tab) => void }) {
  return (
    <header className="sticky top-0 z-20 border-b border-line bg-bg/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-col gap-3 px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <a href="./" className="flex min-w-0 items-center gap-3">
            <Logo />
            <span className="min-w-0">
              <span className="block whitespace-nowrap text-lg font-semibold leading-tight tracking-tight">Hash Perp</span>
              <span className="mt-0.5 flex items-center gap-2">
                <span className="whitespace-nowrap rounded-full border border-copper/60 px-2 py-0.5 font-mono text-[11px] leading-none text-copper">
                  {isLocal ? "Local chain" : "Mordor testnet"}
                </span>
                <span className="hidden truncate font-mono text-xs text-muted sm:inline">ETC hashrate perpetual</span>
              </span>
            </span>
          </a>
          <Wallet />
        </div>
        <nav className="grid grid-cols-2 gap-1 rounded-xl border border-line p-1 sm:flex sm:w-fit" aria-label="Sections">
          <TabButton active={tab === "desk"} onClick={() => onTab("desk")}>
            Desk
          </TabButton>
          <TabButton active={tab === "mechanics"} onClick={() => onTab("mechanics")}>
            How it works
          </TabButton>
        </nav>
      </div>
    </header>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn("min-h-11 rounded-lg px-3 text-sm sm:px-4", active ? "bg-surface-2 text-fg" : "text-muted")}
    >
      {children}
    </button>
  );
}

function Logo() {
  return (
    <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true" className="shrink-0">
      <rect width="36" height="36" rx="8" fill="var(--color-jade-dim)" />
      <path d="M8 24 V12 H14 V17 H17 V12 H23 V24 H17 V19 H14 V24 Z" fill="var(--color-jade)" />
      <path d="M24 14 H29 V24 H24 Z" fill="var(--color-copper)" />
    </svg>
  );
}

function Wallet() {
  const connection = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const disconnect = useDisconnect();
  const switchChain = useSwitchChain();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !menu.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  if (connection.status === "connected") {
    const wrong = connection.chainId !== chain.id;
    const link = explorerUrl("address", connection.address);
    return (
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {wrong ? (
          <Button variant="copper" disabled={switchChain.isPending} onClick={() => switchChain.mutate({ chainId: chain.id })}>
            Switch to {chain.name}
          </Button>
        ) : null}
        <div ref={menu} className="relative">
          <Button aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="font-mono">
            {shorten(connection.address)}
          </Button>
          {open ? (
            <div role="menu" className="absolute right-0 mt-2 w-56 rounded-xl border border-line bg-bg-raise p-2 shadow-lg">
              <div className="px-2 py-1 text-xs text-muted">Connected with {connection.connector.name}</div>
              {link ? (
                <a role="menuitem" href={link} target="_blank" rel="noreferrer" className="block rounded-lg px-2 py-2 text-sm hover:bg-surface-2">
                  View on explorer
                </a>
              ) : null}
              <button
                role="menuitem"
                type="button"
                className="block w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-surface-2"
                onClick={() => {
                  disconnect.mutate();
                  setOpen(false);
                }}
              >
                Disconnect
              </button>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // EIP-6963 wallets announce themselves by name. Show the generic entry only when none did.
  const named = connectors.filter((c) => c.type === "injected" && c.id !== "injected");
  const shown = named.length > 0 ? named : connectors.filter((c) => c.id === "injected" && typeof window !== "undefined" && "ethereum" in window);

  return (
    <div ref={menu} className="relative shrink-0">
      <Button variant="jade" aria-haspopup="menu" aria-expanded={open} disabled={connect.isPending} onClick={() => setOpen((v) => !v)}>
        {connect.isPending ? "Connecting…" : "Connect wallet"}
      </Button>
      {open ? (
        <div role="menu" className="absolute right-0 mt-2 w-64 rounded-xl border border-line bg-bg-raise p-2 shadow-lg">
          {shown.length === 0 ? (
            <p className="px-2 py-2 text-sm text-muted">No browser wallet found. Install one that supports custom networks, such as MetaMask, then reload.</p>
          ) : (
            shown.map((connector) => (
              <button
                key={connector.uid}
                role="menuitem"
                type="button"
                className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-surface-2"
                // Connect on whatever chain the wallet is on; the header then offers the switch.
                onClick={() => connect.mutate({ connector }, { onSuccess: () => setOpen(false) })}
              >
                {connector.icon ? <img src={connector.icon} alt="" width={20} height={20} className="rounded" /> : <span className="h-5 w-5 rounded bg-surface-2" />}
                {connector.id === "injected" ? "Browser wallet" : connector.name}
              </button>
            ))
          )}
          {connect.error ? <p className="px-2 py-2 text-xs text-copper">{connect.error.message.split("\n")[0]}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
