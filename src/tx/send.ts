import type { Blockhash, Connection, Keypair, Transaction } from "@solana/web3.js";
import logger from "../logger/index.js";

export interface SendOptions {
  /** Send retries per tx on top of the first attempt (FR-3.6). */
  maxRetries: number;
  /** Linear backoff base in ms (attempt N waits N × base). */
  backoffBaseMs?: number;
}

/**
 * Sign SDK-built transactions with the wallet keypair and send them in order,
 * confirming each before sending the next (FR-3.6: retry + backoff).
 * Returns the confirmed transaction signatures in send order.
 */
export async function signAndSend(
  connection: Connection,
  wallet: Keypair,
  txs: Transaction[],
  opts: SendOptions,
): Promise<string[]> {
  const signatures: string[] = [];
  for (const tx of txs) {
    signatures.push(await sendWithRetry(connection, wallet, tx, opts));
  }
  return signatures;
}

/**
 * Send with retry. Two failure families need different handling:
 *
 * - Generic failures (RPC error, timeout): re-send the SAME bytes. The network
 *   dedups by signature, so this can never double-execute; the tx may still be
 *   in flight and land.
 * - "Blockhash not found" (simulation or send): the baked-in blockhash has
 *   expired, so the tx can NEVER land — re-signing over a fresh blockhash is
 *   safe (no double-execution risk) and is the only way to make progress.
 */
async function sendWithRetry(
  connection: Connection,
  wallet: Keypair,
  tx: Transaction,
  opts: SendOptions,
): Promise<string> {
  const maxAttempts = opts.maxRetries + 1;
  const backoffBaseMs = opts.backoffBaseMs ?? 2_000;
  let lastErr: unknown;
  tx.sign(wallet); // initial signing; re-signed only on blockhash expiry
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const signature = await connection.sendRawTransaction(tx.serialize());
      const confirmation = await connection.confirmTransaction(signature, "confirmed");
      if (confirmation.value.err) {
        throw new Error(`tx ${signature} failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
      }
      logger.info({ txSignature: signature }, "txConfirmed");
      return signature;
    } catch (err: unknown) {
      lastErr = err;
      if (isBlockhashExpired(err)) {
        // Re-sign over a fresh blockhash: the old tx is provably unlandable.
        const { blockhash } = await connection.getLatestBlockhash("confirmed");
        reSign(tx, wallet, blockhash);
        logger.warn({ attempt, maxAttempts }, "txBlockhashExpiredResigned");
      } else {
        logger.warn({ err: String(err), attempt, maxAttempts }, "txAttemptFailed");
      }
      if (attempt < maxAttempts) await sleep(backoffBaseMs * attempt);
    }
  }
  throw new Error(`tx failed after ${maxAttempts} attempt(s): ${String(lastErr)}`);
}

/** Detect the expired-blockhash family across send and simulation errors. */
function isBlockhashExpired(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("Blockhash not found") || msg.includes("block hash not found");
}

/**
 * Reset the blockhash and re-sign over it: every signature is derived from the
 * blockhash, so all existing signatures must be cleared before re-signing.
 * The wallet is the only signer in this bot's txs.
 */
function reSign(tx: Transaction, wallet: Keypair, blockhash: Blockhash): void {
  tx.recentBlockhash = blockhash;
  tx.signatures.length = 0;
  tx.sign(wallet);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
