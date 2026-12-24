import { useState } from "react";
import { symbol } from "../config/chains";
import type { AppData } from "../hooks/useAppData";
import { useTx } from "../hooks/useTx";
import { formatCoin, parseAmount } from "../lib/format";
import { Button, Card, Disclosure, Field, Row } from "./ui";

export function AccountCard({ data }: { data: AppData }) {
  const { send, busy } = useTx();
  const [depositText, setDepositText] = useState("");
  const [withdrawText, setWithdrawText] = useState("");

  const wallet = data.walletBalance;
  const margin = data.marginBalance;
  const depositAmount = parseAmount(depositText);
  const withdrawAmount = parseAmount(withdrawText);

  const depositProblem =
    data.blocked ?? (depositAmount === null ? "Enter an amount." : wallet !== undefined && depositAmount > wallet ? `Your wallet holds less than that.` : undefined);
  const withdrawProblem =
    data.blocked ?? (withdrawAmount === null ? "Enter an amount." : margin !== undefined && withdrawAmount > margin ? "More than your margin balance." : undefined);

  return (
    <Card title="Margin account">
      <dl className="grid gap-1 font-mono text-sm">
        <Row k="Wallet" v={wallet === undefined ? "—" : `${formatCoin(wallet)} ${symbol}`} info={`What your wallet holds on this network. Deposits come from it, and it pays the gas of every transaction.`} />
        <Row
          k="Margin balance"
          v={<span data-testid="margin-balance">{margin === undefined ? "—" : `${formatCoin(margin)} ${symbol}`}</span>}
          info="What the contract holds for you and no position has locked. You can withdraw it or lock it into a position."
        />
      </dl>
      <Disclosure name="margin-balance" title="What the margin balance is" className="mt-1">
        <p className="text-xs" data-testid="margin-balance-note">
          The margin balance is what you can withdraw or lock into positions. Closed positions, and the execution bounties, reading bounties and liquidation penalties you earn, are paid into it.
        </p>
      </Disclosure>

      <form
        className="mt-2 flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (depositProblem || depositAmount === null) return;
          void send(`Deposit ${formatCoin(depositAmount)} ${symbol}`, { functionName: "deposit", args: [], value: depositAmount }).then((ok) => ok && setDepositText(""));
        }}
      >
        <Field id="deposit" label="Deposit" suffix={symbol} placeholder="0.0" value={depositText} onChange={(e) => setDepositText(e.target.value)} className="min-w-0 flex-1" />
        <Button type="submit" variant="primary" disabled={busy || Boolean(depositProblem)} title={depositProblem}>
          Deposit
        </Button>
      </form>

      <form
        className="mt-3 flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (withdrawProblem || withdrawAmount === null) return;
          void send(`Withdraw ${formatCoin(withdrawAmount)} ${symbol}`, { functionName: "withdraw", args: [withdrawAmount] }).then((ok) => ok && setWithdrawText(""));
        }}
      >
        <Field
          id="withdraw"
          label="Withdraw"
          suffix={symbol}
          placeholder="0.0"
          value={withdrawText}
          onChange={(e) => setWithdrawText(e.target.value)}
          className="min-w-0 flex-1"
        />
        <Button type="submit" disabled={busy || Boolean(withdrawProblem)} title={withdrawProblem}>
          Withdraw
        </Button>
      </form>
      {margin !== undefined && margin > 0n ? (
        <button type="button" className="mt-2 text-xs text-muted underline decoration-line underline-offset-2 hover:text-fg" onClick={() => setWithdrawText(formatCoin(margin, 18).replace(/,/g, "").replace(/\.?0+$/, ""))}>
          Use full margin balance
        </button>
      ) : null}
    </Card>
  );
}
