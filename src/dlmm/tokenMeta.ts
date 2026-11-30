/**
 * Automatic token symbol resolution (best-effort).
 *
 * SPL mint accounts on-chain carry NO symbol/name — only decimals. So symbols
 * are fetched from DexScreener's public API once per mint and cached for the
 * process lifetime. The `tokenNames` config always overrides anything
 * resolved here.
 */
const cache = new Map<string, string>();

interface DexScreenerPair {
  baseToken: { symbol?: string };
}

/** Resolve a display symbol for a mint via DexScreener; null when unknown. */
export async function fetchTokenSymbol(mint: string): Promise<string | null> {
  const cached = cache.get(mint);
  if (cached !== undefined) return cached;
  try {
    // 5s timeout so a slow API never delays the strategy loop.
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as { pairs?: DexScreenerPair[] };
    const symbol = json.pairs?.[0]?.baseToken.symbol ?? null;
    cache.set(mint, symbol ?? "");
    return symbol;
  } catch {
    // Negative-cache empty so we do not retry a failing endpoint every poll.
    cache.set(mint, "");
    return null;
  }
}
