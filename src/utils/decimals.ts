import { Connection, PublicKey } from "@solana/web3.js";

/**
 * Mint decimals cache (in-memory, per process). Fetches via getParsedAccountInfo
 * once per mint and caches; failures throw to the caller.
 */
const cache = new Map<string, number>();

/** wSOL mint — always 9, avoids an RPC round-trip. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export async function getMintDecimals(
  connection: Connection,
  mint: PublicKey | string,
): Promise<number> {
  const address = typeof mint === "string" ? mint : mint.toString();
  if (address === WSOL_MINT) return 9;
  const cached = cache.get(address);
  if (cached !== undefined) return cached;
  const info = await connection.getParsedAccountInfo(new PublicKey(address));
  const decimals = (info.value?.data as { parsed?: { info?: { decimals?: number } } })?.parsed?.info?.decimals;
  if (typeof decimals !== "number") throw new Error(`Could not read decimals for mint ${address}`);
  cache.set(address, decimals);
  return decimals;
}
