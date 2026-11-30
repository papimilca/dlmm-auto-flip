import { BN } from "bn.js";
import type { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type DLMM from "@meteora-ag/dlmm";
import type { LevelExecution, LevelExecutor, ReverseExecution, ReverseExecutor } from "../strategy/monitor.js";
import type { AppConfig } from "../config/schema.js";
import type { StateStore, PendingReAdd } from "../state/persistence.js";
import type { TelegramNotifier } from "../notify/telegram.js";
import { loadPool } from "../dlmm/pool.js";
import { logAction } from "../logger/index.js";
import { getWalletBalanceForMint } from "../utils/solana.js";
import { getMintDecimals } from "../utils/decimals.js";
import { formatAmount } from "../utils/format.js";
import { signAndSend } from "./send.js";
import { planWithdrawBase, planWithdrawQuote } from "./withdraw.js";
import { planReAddBase, planReAddQuoteBidAsk, planReAddQuoteSpot } from "./readd.js";

export interface LiveExecutorDeps {
  connection: Connection;
  wallet: Keypair;
  config: AppConfig;
  notifier: TelegramNotifier;
  store: StateStore;
}

/**
 * Live level executor (Fase 4, T-4.1/T-4.2): withdraw ALL remaining base-side
 * liquidity of the position, then re-add it to the SAME position over the
 * base-side bins (FR-3, FR-4.1a). Any throw aborts the level — the engine
 * stops the cycle (FR-3.6); `dryRun` is enforced upstream: this executor is
 * only ever wired when config.dryRun === false (FR-6.1).
 *
 * Half-flip safety: once the withdraw confirms, a PendingReAdd record is
 * persisted BEFORE the re-add is attempted. If the re-add fails, the record
 * stays and the recovery path retries it on the next tick — the withdrawn
 * tokens never sit idle in the wallet unseen (liquidity-gap prevention).
 */
export function liveExecutor(deps: LiveExecutorDeps): LevelExecutor {
  return async (exec: LevelExecution) => {
    const { connection, wallet, config, notifier, store } = deps;
    const user = wallet.publicKey;
    const pool = await loadPool(connection, exec.poolAddress);
    // Re-derive fresh state: the active bin may have moved since the trigger.
    const activeBin = await pool.getActiveBin();

    // 1. Withdraw (FR-3.2/FR-3.4)
    const plan = await planWithdrawBase(pool, exec.positionAddress, user, activeBin.binId);
    if (!plan) {
      logAction("levelSkippedNoBaseLiquidity", {
        positionAddress: exec.positionAddress,
        level: exec.level,
      });
      notifier.send(
        `ℹ️ *Level ${exec.level} skipped — no base liquidity left*\nposition: \`${exec.positionAddress}\``,
      );
      return;
    }
    const withdrawSigs = await signAndSend(connection, wallet, plan.txs, {
      maxRetries: config.txMaxRetries,
    });
    logAction("withdrawSuccess", {
      positionAddress: exec.positionAddress,
      level: exec.level,
      amountX: plan.baseAmountX,
      bins: `${plan.fromBinId}-${plan.toBinId}`,
      txSignatures: withdrawSigs,
    });
    notifier.send(
      `✅ *Withdraw level ${exec.level}* — *${exec.pairLabel}*\nposition: \`${exec.positionAddress}\`\namount: *${await fmtAmount(connection, pool.tokenX.mint.address, exec.baseSymbol, plan.baseAmountX)}*\nbins: ${plan.fromBinId}–${plan.toBinId}\ntx: ${withdrawSigs.map(sigLinks(exec.poolAddress)).join(", ")}`,
    );

    // Persist the half-flip BEFORE attempting the re-add: if the re-add throws,
    // the recovery path has everything needed to retry it later.
    store.setPendingReAdd(exec.positionAddress, {
      side: "base",
      level: exec.level,
      amount: plan.baseAmountX,
      lowerBinId: plan.lowerBinId,
      upperBinId: plan.upperBinId,
      priceAtWithdraw: activeBin.pricePerToken,
      withdrawSignatures: withdrawSigs,
    });

    // 2. Re-add to the same position (FR-4.1a).
    await reAddBase(deps, pool, exec.positionAddress, exec.level, plan.baseAmountX, plan.lowerBinId, plan.upperBinId, exec.poolAddress);
    store.clearPendingReAdd(exec.positionAddress);
  };
}

/**
 * Retry a persisted half-flip (recovery path): re-add the withdrawn tokens
 * using the recorded amount and bin range. Called from the monitor tick until
 * it succeeds; clears the record on completion (including safe-skip outcomes,
 * which are terminal for this record).
 */
export async function retryPendingReAdd(
  deps: LiveExecutorDeps,
  poolAddress: string,
  positionAddress: string,
  pending: PendingReAdd,
): Promise<void> {
  const pool = await loadPool(deps.connection, poolAddress);
  if (pending.side === "base") {
    await reAddBase(deps, pool, positionAddress, pending.level, pending.amount, pending.lowerBinId, pending.upperBinId, poolAddress);
  } else {
    await reAddQuote(deps, pool, positionAddress, pending.level, pending.amount, pending.lowerBinId, pending.upperBinId, poolAddress);
  }
  deps.store.clearPendingReAdd(positionAddress);
}

/**
 * Re-add the base (X) side to the same position (FR-4.1a). Throws on send
 * failure (recovery keeps the PendingReAdd record); returns on success or
 * safe skip.
 */
async function reAddBase(
  deps: LiveExecutorDeps,
  pool: DLMM,
  positionAddress: string,
  level: number,
  amountX: string,
  lowerBinId: number,
  upperBinId: number,
  poolAddress: string,
): Promise<void> {
  const { connection, wallet, config, notifier } = deps;
  const user = wallet.publicKey;
  // Refresh state first: the tx pins the active bin seen at build time and the
  // price has been moving (the withdraw itself shifts it), so a stale activeId
  // trips error 6004.
  await pool.refetchStates();
  // Recompute the base-side range from the FRESH active bin: the price may
  // have rebounded past the withdrawn range since the withdraw, in which
  // case the old range is no longer strictly above the active bin (bins at
  // or below the active bin hold token Y, and a singleSidedX add over such
  // a range fails with token "insufficient funds").
  const freshActiveBin = await pool.getActiveBin();
  const addFromBinId = Math.max(freshActiveBin.binId + 1, lowerBinId);
  if (addFromBinId > upperBinId) {
    logAction("reAddSkippedPriceRebounded", {
      positionAddress,
      level,
      activeBinId: freshActiveBin.binId,
      upperBinId,
      amountX,
    });
    notifier.send(
      `ℹ️ *Level ${level} re-add skipped — price rebounded above the position range*\nposition: \`${positionAddress}\`\nactive bin: ${freshActiveBin.binId} ≥ upper bin: ${upperBinId}\namount stays in wallet: *${await fmtAmount(connection, pool.tokenX.mint.address, mintSymbol(config, pool.tokenX.mint.address), amountX)}*`,
    );
    return;
  }
  // Cap the add amount to the wallet's ACTUAL X balance: the pre-withdraw
  // estimate can exceed what removeLiquidity actually delivered (per-bin
  // rounding leaves residue), which would fail the add with token
  // "insufficient funds" on every retry.
  const requestedX = new BN(amountX);
  const balanceX = await getWalletBalanceForMint(connection, user, pool.tokenX.mint.address);
  const addAmountX = BN.min(requestedX, balanceX);
  if (addAmountX.isZero()) {
    logAction("reAddSkippedNoBalance", {
      positionAddress,
      level,
      requestedX: amountX,
      balanceX: balanceX.toString(),
    });
    notifier.send(
      `ℹ️ *Level ${level} re-add skipped — wallet X balance is 0*\nposition: \`${positionAddress}\``,
    );
    return;
  }
  if (addAmountX.lt(requestedX)) {
    logAction("reAddAmountCapped", {
      positionAddress,
      level,
      requestedX: amountX,
      actualX: addAmountX.toString(),
    });
    notifier.send(
      `⚠️ *Level ${level} re-add capped to wallet balance*\nposition: \`${positionAddress}\`\nrequested: *${await fmtAmount(connection, pool.tokenX.mint.address, mintSymbol(config, pool.tokenX.mint.address), amountX)}*\nactual: *${await fmtAmount(connection, pool.tokenX.mint.address, mintSymbol(config, pool.tokenX.mint.address), addAmountX.toString())}*`,
    );
  }
  const addTx = await planReAddBase(pool, positionAddress, user, addAmountX, addFromBinId, upperBinId, config.slippageBps);
  const addSigs = await signAndSend(connection, wallet, [addTx], {
    maxRetries: config.txMaxRetries,
  });
  logAction("reAddSuccess", {
    positionAddress,
    level,
    amountX: addAmountX.toString(),
    bins: `${addFromBinId}-${upperBinId}`,
    txSignatures: addSigs,
  });
  notifier.send(
    `✅ *Re-add level ${level}*\nposition: \`${positionAddress}\`\namount: *${await fmtAmount(connection, pool.tokenX.mint.address, mintSymbol(config, pool.tokenX.mint.address), addAmountX.toString())}*\nbins: ${addFromBinId}–${upperBinId}\ntx: ${addSigs.map(sigLinks(poolAddress)).join(", ")}`,
  );
}

/**
 * Re-add the quote (Y) side to the same position (FR-9.3), strategy from
 * config ("bidask" or "hybrid"). Mirrors the base-side guards.
 */
async function reAddQuote(
  deps: LiveExecutorDeps,
  pool: DLMM,
  positionAddress: string,
  level: number,
  amountY: string,
  lowerBinId: number,
  upperBinId: number,
  poolAddress: string,
): Promise<void> {
  const { connection, wallet, config, notifier } = deps;
  const user = wallet.publicKey;
  await pool.refetchStates();
  const freshActiveBin = await pool.getActiveBin();
  // Quote-side range from the FRESH active bin: bins at/below it hold Y.
  // If the price dropped so far that the range vanished, skip safely.
  const addMaxBinId = Math.min(freshActiveBin.binId, upperBinId);
  if (lowerBinId > addMaxBinId) {
    logAction("reverseReAddSkippedPriceDroppedBelowRange", {
      positionAddress,
      level,
      activeBinId: freshActiveBin.binId,
      lowerBinId,
      amountY,
    });
    notifier.send(
      `ℹ️ *Reverse flip level ${level} re-add skipped — active bin dropped below the position range*\nposition: \`${positionAddress}\`\namount stays in wallet: *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), amountY)}*`,
    );
    return;
  }
  // Cap to the wallet's ACTUAL Y balance (per-bin rounding can leave the
  // delivered amount below the estimate).
  const requestedY = new BN(amountY);
  const balanceY = await getWalletBalanceForMint(connection, user, pool.tokenY.mint.address);
  const addAmountY = BN.min(requestedY, balanceY);
  if (addAmountY.isZero()) {
    logAction("reverseReAddSkippedNoBalance", {
      positionAddress,
      level,
      requestedY: amountY,
      balanceY: balanceY.toString(),
    });
    notifier.send(
      `ℹ️ *Reverse flip level ${level} re-add skipped — wallet Y balance is 0*\nposition: \`${positionAddress}\``,
    );
    return;
  }
  if (addAmountY.lt(requestedY)) {
    logAction("reverseReAddAmountCapped", {
      positionAddress,
      level,
      requestedY: amountY,
      actualY: addAmountY.toString(),
    });
    notifier.send(
      `⚠️ *Reverse flip level ${level} re-add capped to wallet balance*\nposition: \`${positionAddress}\`\nrequested: *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), amountY)}*\nactual: *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), addAmountY.toString())}*`,
    );
  }

  const rf = config.reverseFlip;
  if (rf.strategy === "bidask") {
    const tx = await planReAddQuoteBidAsk(pool, positionAddress, user, addAmountY, lowerBinId, addMaxBinId, config.slippageBps);
    const sigs = await signAndSend(connection, wallet, [tx], { maxRetries: config.txMaxRetries });
    logAction("reverseReAddSuccess", {
      positionAddress,
      level,
      amountY: addAmountY.toString(),
      strategy: "bidask",
      bins: `${lowerBinId}-${addMaxBinId}`,
      txSignatures: sigs,
    });
    notifier.send(
      `✅ *Reverse re-add level ${level} (bid-ask)*\nposition: \`${positionAddress}\`\namount: *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), addAmountY.toString())}*\nbins: ${lowerBinId}–${addMaxBinId}\ntx: ${sigs.map(sigLinks(poolAddress)).join(", ")}`,
    );
    return;
  }

  // hybrid: split the amount — part BidAsk (Y side), part Spot spanning the
  // active bin so the Y can convert back to X on the next drop (FR-9.3).
  const bidAskPct = rf.hybridBidAskPct;
  const bidAskY = addAmountY.muln(bidAskPct).divn(100);
  const spotY = addAmountY.sub(bidAskY);
  const sigs: string[] = [];
  if (!bidAskY.isZero()) {
    const tx = await planReAddQuoteBidAsk(pool, positionAddress, user, bidAskY, lowerBinId, addMaxBinId, config.slippageBps);
    sigs.push(...(await signAndSend(connection, wallet, [tx], { maxRetries: config.txMaxRetries })));
  }
  if (!spotY.isZero()) {
    const tx = await planReAddQuoteSpot(pool, positionAddress, user, spotY, lowerBinId, addMaxBinId, upperBinId, config.slippageBps);
    sigs.push(...(await signAndSend(connection, wallet, [tx], { maxRetries: config.txMaxRetries })));
  }
  logAction("reverseReAddSuccess", {
    positionAddress,
    level,
    amountY: addAmountY.toString(),
    strategy: "hybrid",
    bidAskY: bidAskY.toString(),
    spotY: spotY.toString(),
    bins: `${lowerBinId}-${addMaxBinId}`,
    txSignatures: sigs,
  });
  notifier.send(
    `✅ *Reverse re-add level ${level} (hybrid)*\nposition: \`${positionAddress}\`\namount: *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), addAmountY.toString())}* (bid-ask *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), bidAskY.toString())}* / spot *${await fmtAmount(connection, pool.tokenY.mint.address, mintSymbol(config, pool.tokenY.mint.address), spotY.toString())}*)\nbins: ${lowerBinId}–${addMaxBinId}\ntx: ${sigs.map(sigLinks(poolAddress)).join(", ")}`,
  );
}

/**
 * Reverse flip live executor (FR-9): withdraw ALL quote-side liquidity of the
 * position, then re-add the Y token to the SAME position — strategy from
 * config: "bidask" (all BidAsk single-sided Y) or "hybrid" (part BidAsk, part
 * Spot so Y can convert back to X when the price drops again, FR-9.3).
 * Same guards as the level executor (dryRun enforced upstream, FR-9.6).
 * Half-flip safety mirrors the level executor (persisted PendingReAdd).
 */
export function liveReverseExecutor(deps: LiveExecutorDeps): ReverseExecutor {
  return async (exec: ReverseExecution) => {
    const { connection, wallet, config, notifier, store } = deps;
    const user = wallet.publicKey;
    const pool = await loadPool(connection, exec.poolAddress);
    // Fresh state: the active bin may have moved since the trigger.
    const activeBin = await pool.getActiveBin();

    // 1. Withdraw the quote (Y) side (FR-9.2)
    const plan = await planWithdrawQuote(pool, exec.positionAddress, user, activeBin.binId);
    if (!plan) {
      logAction("reverseFlipSkippedNoQuoteLiquidity", {
        positionAddress: exec.positionAddress,
        level: exec.level,
      });
      notifier.send(
        `ℹ️ *Reverse flip level ${exec.level} skipped — no quote liquidity left*\nposition: \`${exec.positionAddress}\``,
      );
      return;
    }
    const withdrawSigs = await signAndSend(connection, wallet, plan.txs, {
      maxRetries: config.txMaxRetries,
    });
    logAction("reverseWithdrawSuccess", {
      positionAddress: exec.positionAddress,
      level: exec.level,
      amountY: plan.quoteAmountY,
      bins: `${plan.fromBinId}-${plan.toBinId}`,
      txSignatures: withdrawSigs,
    });
    notifier.send(
      `✅ *Reverse withdraw level ${exec.level}* — *${exec.pairLabel}*\nposition: \`${exec.positionAddress}\`\namount: *${await fmtAmount(connection, pool.tokenY.mint.address, exec.quoteSymbol, plan.quoteAmountY)}*\nbins: ${plan.fromBinId}–${plan.toBinId}\ntx: ${withdrawSigs.map(sigLinks(exec.poolAddress)).join(", ")}`,
    );

    // Persist the half-flip BEFORE attempting the re-add.
    store.setPendingReAdd(exec.positionAddress, {
      side: "quote",
      level: exec.level,
      amount: plan.quoteAmountY,
      lowerBinId: plan.lowerBinId,
      upperBinId: plan.upperBinId,
      priceAtWithdraw: activeBin.pricePerToken,
      reverseStrategy: config.reverseFlip.strategy,
      withdrawSignatures: withdrawSigs,
    });

    // 2. Re-add to the same position (FR-9.3).
    await reAddQuote(deps, pool, exec.positionAddress, exec.level, plan.quoteAmountY, plan.lowerBinId, plan.upperBinId, exec.poolAddress);
    store.clearPendingReAdd(exec.positionAddress);
  };
}

/** Explorer link per signature (FR-7.6). */
function sigLinks(poolAddress: string): (sig: string) => string {
  // poolAddress captured just to keep the call site explicit about the pool;
  // explorer links are signature-based.
  void poolAddress;
  return (sig) => `[\`${sig.slice(0, 8)}…\`](https://solscan.io/tx/${sig})`;
}

/** Human-readable "1.5 SOL" for a raw token amount (decimals fetched from mint). */
async function fmtAmount(
  connection: Connection,
  mint: PublicKey,
  symbol: string,
  raw: string,
): Promise<string> {
  const decimals = await getMintDecimals(connection, mint).catch(() => 0);
  return `${formatAmount(raw, decimals)} ${symbol}`;
}

/** Symbol for a mint from config tokenNames, falling back to a short prefix. */
function mintSymbol(config: AppConfig, mint: PublicKey): string {
  return config.tokenNames?.[mint.toString()] ?? mint.toString().slice(0, 4) + "…" + mint.toString().slice(-4);
}
