import { formatUnits, parseUnits } from "viem";

/** A fixed-point bigint as a grouped decimal string, rounded half away from zero to `digits`. */
export function formatFixed(value: bigint, decimals: number, digits: number): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const drop = decimals - digits;
  const rounded = drop > 0 ? (magnitude + 10n ** BigInt(drop) / 2n) / 10n ** BigInt(drop) : magnitude * 10n ** BigInt(-drop);
  const text = formatUnits(rounded, digits);
  const [whole = "0", fraction = ""] = text.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = digits > 0 ? `${grouped}.${fraction.padEnd(digits, "0")}` : grouped;
  return negative && rounded !== 0n ? `−${body}` : body;
}

/** Wei as coin with `digits` decimals. */
export const formatCoin = (wei: bigint, digits = 4): string => formatFixed(wei, 18, digits);

/** Wei as coin, signed with an explicit plus. */
export function formatSignedCoin(wei: bigint, digits = 4): string {
  const text = formatCoin(wei, digits);
  return wei > 0n && !/^0[.,0]*$/.test(text) ? `+${text}` : text;
}

/** An index or mark in wei per unit per day, with enough decimals to show four significant digits. */
export function formatIndex(wei: bigint): string {
  const WAD = 10n ** 18n;
  const magnitude = wei < 0n ? -wei : wei;
  const digits = magnitude >= 100n * WAD ? 2 : magnitude >= WAD ? 4 : magnitude >= WAD / 100n ? 5 : 8;
  return formatFixed(wei, 18, digits);
}

const SI_PREFIXES = ["", "k", "M", "G", "T", "P", "E", "Z", "Y"];

/** A large integer such as a difficulty, with an SI prefix and three significant digits. Display only. */
export function formatCompact(value: bigint): string {
  let tier = 0;
  let scale = 1n;
  while (value >= scale * 1000n && tier < SI_PREFIXES.length - 1) {
    scale *= 1000n;
    tier += 1;
  }
  const scaled = Number((value * 1000n) / scale) / 1000;
  const digits = tier === 0 ? 0 : scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)}${SI_PREFIXES[tier] ? ` ${SI_PREFIXES[tier]}` : ""}`;
}

/** Position size (18 decimals) in units, trimmed of trailing zeros. */
export function formatSize(size: bigint, digits = 4): string {
  const text = formatFixed(size, 18, digits);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** An 18-decimal ratio as a percentage. */
export function formatPercent(wad: bigint, digits = 2, signed = false): string {
  const text = formatFixed(wad, 16, digits);
  return `${signed && wad > 0n ? "+" : ""}${text}%`;
}

/** Shorten an address or hash for display. */
export function shorten(hex: string, lead = 6, tail = 4): string {
  return hex.length <= lead + tail + 1 ? hex : `${hex.slice(0, lead)}…${hex.slice(-tail)}`;
}

/** Parse a user-typed decimal into an 18-decimal bigint. Null when it is not a positive number. */
export function parseAmount(input: string): bigint | null {
  const text = input.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(text) || text === "" || text === ".") return null;
  const [, fraction = ""] = text.split(".");
  if (fraction.length > 18) return null;
  try {
    const value = parseUnits(text, 18);
    return value > 0n ? value : null;
  } catch {
    return null;
  }
}

/** Approximate duration of a number of blocks. */
export function formatBlocksDuration(blocks: bigint, blockTimeMs: bigint): string {
  const minutes = Number((blocks * blockTimeMs) / 1000n) / 60;
  if (minutes < 1) return "under a minute";
  if (minutes < 90) return `about ${Math.round(minutes)} min`;
  const hours = minutes / 60;
  if (hours < 48) return `about ${hours.toFixed(1)} h`;
  return `about ${Math.round(hours / 24)} days`;
}
