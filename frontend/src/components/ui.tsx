import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";

export function cn(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function Card({ title, aside, children, className }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn("min-w-0 rounded-2xl border border-line bg-surface p-4 sm:p-5", className)}>
      {title ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">{title}</h2>
          {aside}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export type Tone = "jade" | "copper" | "neutral";

export function Stat({
  label,
  value,
  unit,
  hint,
  tone = "neutral",
  className,
  testId,
}: {
  label: string;
  value: string;
  unit: string;
  hint?: ReactNode;
  tone?: Tone;
  className?: string;
  testId?: string;
}) {
  return (
    <div className={cn("min-w-0 rounded-2xl border border-line bg-surface px-4 py-3", className)}>
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className="mt-1 truncate font-mono text-lg font-medium text-fg sm:text-xl" title={value} data-testid={testId}>
        {value}
      </div>
      <div className="mt-1 text-xs text-muted">{unit}</div>
      {hint ? (
        <div className={cn("mt-1 font-mono text-xs", tone === "jade" && "text-jade", tone === "copper" && "text-copper", tone === "neutral" && "text-muted")}>
          {hint}
        </div>
      ) : null}
    </div>
  );
}

export function Row({ k, v, tone }: { k: string; v: ReactNode; tone?: Tone }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">{k}</dt>
      <dd className={cn("text-right", tone === "jade" && "text-jade", tone === "copper" && "text-copper", (!tone || tone === "neutral") && "text-fg")}>{v}</dd>
    </div>
  );
}

export function Mini({ k, v, tone }: { k: string; v: ReactNode; tone?: Tone }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted">{k}</dt>
      <dd className={cn("break-words", tone === "jade" && "text-jade", tone === "copper" && "text-copper", (!tone || tone === "neutral") && "text-fg")}>{v}</dd>
    </div>
  );
}

type Variant = "primary" | "jade" | "copper" | "outline";

export function Button({ variant = "outline", className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type="button"
      {...rest}
      className={cn(
        "min-h-11 rounded-xl px-4 text-sm font-medium transition-colors",
        variant === "primary" && "bg-fg text-bg",
        variant === "jade" && "bg-jade text-bg",
        variant === "copper" && "bg-copper text-bg",
        variant === "outline" && "border border-line text-fg hover:border-jade disabled:hover:border-line",
        className,
      )}
    />
  );
}

export function Field({ id, label, suffix, hint, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { id: string; label: string; suffix?: string; hint?: ReactNode }) {
  return (
    <div className={className}>
      <label className="block text-xs uppercase tracking-wide text-muted" htmlFor={id}>
        {label}
      </label>
      <div className="mt-2 flex min-h-11 items-center rounded-xl border border-line bg-bg focus-within:border-jade">
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          {...rest}
          className="min-h-11 w-full min-w-0 bg-transparent px-3 font-mono text-fg outline-none placeholder:text-muted/60"
        />
        {suffix ? <span className="shrink-0 pr-3 font-mono text-xs text-muted">{suffix}</span> : null}
      </div>
      {hint ? <div className="mt-1 text-xs text-muted">{hint}</div> : null}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}
