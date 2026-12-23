import { useState } from "react";
import { isLocal } from "./config/chains";
import { Desk } from "./components/Desk";
import { Header, type Tab } from "./components/Header";
import { Mechanics } from "./components/Mechanics";
import { TxTray } from "./components/TxTray";
import { useAppData } from "./hooks/useAppData";

export function App() {
  const [tab, setTab] = useState<Tab>("desk");
  const data = useAppData();

  return (
    <div className="min-h-screen bg-bg text-fg">
      <div className="h-1 bg-jade" />
      <Header tab={tab} onTab={setTab} />
      <main className="mx-auto max-w-6xl px-4 py-5 pb-28">
        <p className="mb-4 text-xs text-muted">
          {isLocal
            ? "Local development chain. Nothing here has value."
            : "Testnet deployment of unaudited contracts. Mordor coins have no value; do not send real funds."}
        </p>
        {tab === "desk" ? <Desk data={data} /> : <Mechanics data={data} />}
      </main>
      <TxTray />
    </div>
  );
}
