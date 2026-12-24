import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";
import { createPortal } from "react-dom";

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
  info,
  tone = "neutral",
  className,
  testId,
}: {
  label: string;
  value: string;
  unit: string;
  hint?: ReactNode;
  /** What the figure is, in one to three sentences. Shown from an icon beside the label. */
  info?: ReactNode;
  tone?: Tone;
  className?: string;
  testId?: string;
}) {
  return (
    <div className={cn("min-w-0 rounded-2xl border border-line bg-surface px-4 py-3", className)}>
      <div className="text-xs uppercase tracking-wide text-muted">
        <Labelled text={label} info={info} />
      </div>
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

export function Row({ k, v, tone, info }: { k: string; v: ReactNode; tone?: Tone; info?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted">
        <Labelled text={k} info={info} />
      </dt>
      <dd className={cn("max-w-[70%] shrink-0 text-right", tone === "jade" && "text-jade", tone === "copper" && "text-copper", (!tone || tone === "neutral") && "text-fg")}>{v}</dd>
    </div>
  );
}

export function Mini({ k, v, tone, info }: { k: string; v: ReactNode; tone?: Tone; info?: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted">
        <Labelled text={k} info={info} />
      </dt>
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

/** A label with its info icon. The icon stays on the line of the label's last word. */
function Labelled({ text, info }: { text: string; info?: ReactNode }) {
  if (!info) return <>{text}</>;
  const cut = text.lastIndexOf(" ") + 1;
  return (
    <>
      {text.slice(0, cut)}
      <span className="whitespace-nowrap">
        {text.slice(cut)}
        <InfoTip label={text}>{info}</InfoTip>
      </span>
    </>
  );
}

/**
 * One fact of the page's state: a short label and what holds now. For figures and sentences that
 * used to sit inside a paragraph and have to stay in view when the paragraph is folded away.
 */
export function Fact({ k, children, tone, info, testId }: { k: string; children: ReactNode; tone?: Tone; info?: ReactNode; testId?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted">
        <Labelled text={k} info={info} />
      </dt>
      <dd className={cn("mt-0.5 break-words text-sm", tone === "copper" ? "text-copper" : tone === "jade" ? "text-jade" : "text-fg")} data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

export function Caret({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className={cn("h-3 w-3 shrink-0 text-jade transition-transform", open && "rotate-90")}>
      <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * An explanation folded behind its title. Closed until asked for, and what it holds is not in the
 * page while it is closed. `summary` is one line of state shown beside the title while closed.
 * `name` identifies it to the end-to-end test.
 */
export function Disclosure({
  title,
  summary,
  name,
  defaultOpen = false,
  children,
  className,
}: {
  title: string;
  summary?: ReactNode;
  name?: string;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cn("min-w-0", className)}>
      <button
        type="button"
        id={`${id}-toggle`}
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        data-disclosure={name}
        onClick={() => setOpen(!open)}
        className="group flex min-h-9 w-full items-center gap-2 rounded-lg py-1.5 text-left text-sm text-fg hover:text-jade"
      >
        <Caret open={open} />
        <span className="shrink-0 underline decoration-line decoration-dotted underline-offset-4 group-hover:decoration-jade">{title}</span>
        {summary && !open ? <span className="ml-auto min-w-0 truncate pl-2 text-right font-mono text-xs text-muted">{summary}</span> : null}
      </button>
      {open ? (
        <div id={`${id}-panel`} role="region" aria-labelledby={`${id}-toggle`} className="grid gap-2 pb-3 pl-5 pt-1 text-sm text-muted">
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** A group of disclosures, one under the other with a rule between them. */
export function Accordion({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("min-w-0 divide-y divide-line border-y border-line", className)}>{children}</div>;
}

type TipPlace = { left: number; width: number; top?: number; bottom?: number };

/**
 * What one figure is, from a small icon beside its label. Opens on hover and on focus; a tap or
 * click keeps it open until the next one, Escape, or a press anywhere else. The text is drawn in a
 * layer of its own, placed against the window, so no card edge cuts it off and it stays inside a
 * narrow screen.
 */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [place, setPlace] = useState<TipPlace | null>(null);
  const pinned = useRef(false);
  const focused = useRef(false);

  const show = useCallback(() => {
    const el = button.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const width = Math.min(288, vw - 16);
    const left = Math.max(8, Math.min(r.left + r.width / 2 - width / 2, vw - width - 8));
    // Below the icon, unless the icon is near the bottom of the window.
    setPlace(r.bottom > vh - 180 ? { left, width, bottom: vh - r.top + 6 } : { left, width, top: r.bottom + 6 });
  }, []);
  const hide = useCallback(() => {
    pinned.current = false;
    setPlace(null);
  }, []);

  const open = place !== null;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const onDown = (event: PointerEvent) => {
      if (!button.current?.contains(event.target as Node)) hide();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("scroll", show, true);
    window.addEventListener("resize", show);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", show, true);
      window.removeEventListener("resize", show);
    };
  }, [open, show, hide]);

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={`About: ${label}`}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        data-infotip=""
        className="-my-1.5 -ml-0.5 -mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full align-middle text-muted hover:text-jade aria-expanded:text-jade"
        onMouseEnter={show}
        onMouseLeave={() => {
          if (!pinned.current && !focused.current) hide();
        }}
        onFocus={() => {
          focused.current = true;
          show();
        }}
        onBlur={() => {
          focused.current = false;
          hide();
        }}
        onClick={(event) => {
          // Inside a label or a form, a press on the icon is not a press on what it sits in.
          event.preventDefault();
          event.stopPropagation();
          if (pinned.current) hide();
          else {
            pinned.current = true;
            show();
          }
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5">
          <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
          <path d="M8 7.2v4.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {place
        ? createPortal(
            <div
              id={id}
              role="tooltip"
              style={{ left: place.left, width: place.width, top: place.top, bottom: place.bottom }}
              className="pointer-events-none fixed z-50 rounded-xl border border-line bg-bg px-3 py-2 text-left font-sans text-xs font-normal normal-case leading-relaxed tracking-normal text-fg shadow-lg shadow-black/40"
            >
              {children}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
