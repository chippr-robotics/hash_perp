import { explorerUrl } from "../config/chains";
import { useTx, type TxStatus } from "../hooks/useTx";
import { shorten } from "../lib/format";
import { cn } from "./ui";

const TITLE: Record<TxStatus, string> = {
  confirm: "Confirm in your wallet",
  pending: "Waiting for the chain",
  confirmed: "Confirmed",
  failed: "Failed",
};

/** Transaction progress, announced to assistive technology as it changes. */
export function TxTray() {
  const { entries, dismiss } = useTx();
  return (
    <div aria-live="polite" aria-atomic="false" className="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex flex-col items-center gap-2 p-3 sm:items-end">
      {entries.map((entry) => {
        const link = entry.hash ? explorerUrl("tx", entry.hash) : undefined;
        return (
          <div
            key={entry.id}
            role="status"
            data-tx-status={entry.status}
            className={cn(
              "pointer-events-auto w-full max-w-sm rounded-xl border bg-bg-raise px-4 py-3 text-sm shadow-lg",
              entry.status === "failed" ? "border-copper" : entry.status === "confirmed" ? "border-jade" : "border-line",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className={cn("font-medium", entry.status === "failed" && "text-copper", entry.status === "confirmed" && "text-jade")}>
                  {TITLE[entry.status]}
                </div>
                <div className="text-muted">{entry.label}</div>
              </div>
              <button type="button" aria-label="Dismiss" onClick={() => dismiss(entry.id)} className="-mr-1 min-h-8 min-w-8 rounded-lg text-muted hover:text-fg">
                ×
              </button>
            </div>
            {entry.error ? <p className="mt-2 text-copper">{entry.error}</p> : null}
            {entry.hash ? (
              <p className="mt-2 font-mono text-xs text-muted">
                {link ? (
                  <a href={link} target="_blank" rel="noreferrer" className="underline decoration-line underline-offset-2 hover:text-fg">
                    {shorten(entry.hash, 10, 8)}
                  </a>
                ) : (
                  shorten(entry.hash, 10, 8)
                )}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
