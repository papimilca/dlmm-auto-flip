import type { Connection, Keypair } from "@solana/web3.js";
import type { AppConfig } from "../config/schema.js";
import type { PendingReAdd, StateStore } from "../state/persistence.js";
import { CycleStateMachine } from "./cycle.js";
import { decide, type StrategyParams, type StrategyDecision } from "./decide.js";
import { updateSweepStreak, type SweepStreak, type TriggerAction } from "./engine.js";
import { formatAmount } from "../utils/format.js";
import { loadPool } from "../dlmm/pool.js";
import { toPubkey } from "../utils/solana.js";
import {
  baseTokenRemaining,
  listWalletPositions,
  quoteTokenRemaining,
  type WalletPosition,
} from "../dlmm/position.js";
import logger, { logAction } from "../logger/index.js";
import { TelegramNotifier } from "../notify/telegram.js";

/** Everything the executor needs to run one flip level. */
export interface LevelExecution {
  positionAddress: string;
  poolAddress: string;
  level: number;
  /** pricePct mode only; null in binPct mode. */
  levelPrice: string | null;
  /** binPct mode only; null in pricePct mode. */
  thresholdBinId: number | null;
  pctOfUpper: string | null;
  currentPrice: string;
  activeBinId: number;
  minBinId: number;
  maxBinId: number;
  /** Pair label, e.g. "TOKEN/SOL" (for notifications). */
  pairLabel: string;
  /** Base token symbol + decimals (human-readable amounts in notifications). */
  baseSymbol: string;
  baseDecimals: number;
  /** Quote token symbol + decimals. */
  quoteSymbol: string;
  quoteDecimals: number;
  /** Estimated base (X) amount to withdraw & re-add (raw decimal string). */
  withdrawAmountX: string;
  /** Estimated quote (Y) amount for the reverse flip (raw decimal string). */
  withdrawAmountY: string;
}

/**
 * Executes a triggered level. The dry-run executor only logs/notifies; the
 * live executor (withdraw + re-add, Fase 4) is wired when dryRun is false.
 */
export type LevelExecutor = (exec: LevelExecution) => Promise<void>;

/** A reverse flip (FR-9): withdraw the quote side and flip back. */
export interface ReverseExecution {
  positionAddress: string;
  poolAddress: string;
  /** Level being reversed (== the last executed level). */
  level: number;
  levelPrice: string | null;
  thresholdBinId: number | null;
  pctOfUpper: string | null;
  currentPrice: string;
  activeBinId: number;
  /** Quote-side bin range of the position (holds token Y, FR-9.2). */
  minBinId: number;
  maxBinId: number;
  /** Pair label, e.g. "TOKEN/SOL" (for notifications). */
  pairLabel: string;
  /** Quote token symbol + decimals (human-readable amounts in notifications). */
  quoteSymbol: string;
  quoteDecimals: number;
  /** Estimated quote (Y) amount to withdraw & re-add (raw decimal string). */
  withdrawAmountY: string;
}

export type ReverseExecutor = (exec: ReverseExecution) => Promise<void>;

/**
 * Retries a persisted half-flip (withdraw confirmed, re-add pending): only the
 * re-add is attempted — the withdraw must never be repeated. The live handler
 * is `retryPendingReAdd`; the dry-run handler clears the record (dry-run never
 * withdraws, so a record can only predate a dry-run switch — manual review).
 */
export type PendingReAddHandler = (
  poolAddress: string,
  positionAddress: string,
  pending: PendingReAdd,
) => Promise<void>;

interface Monitor {
  poolAddress: string;
  sm: CycleStateMachine;
  stopped: boolean;
  lowerBinId: number;
  upperBinId: number;
  /** Human-readable pair label, e.g. "TOKEN/SOL". */
  pairLabel: string;
  /** Base/quote token symbols and decimals (human-readable amounts). */
  baseSymbol: string;
  quoteSymbol: string;
  baseDecimals: number;
  quoteDecimals: number;
  /** maxSteps alert sent once per cycle; reset when a new cycle starts. */
  maxStepsAlerted: boolean;
  /** Sweep validation streak (FR-10.3, in-memory per monitor). */
  sweepStreak: SweepStreak | null;
  /** log sweepPending once per streak (FR-10.4). */
  sweepPendingLogged: boolean;
}

/**
 * Multi-position flip engine (FR-2.2, FR-8.7, FR-8.8): one monitor loop per
 * active position, each with its own CycleStateMachine; pools are cached and
 * shared. Activate/deactivate is driven by the Telegram handlers.
 */
export class FlipEngine {
  private readonly monitors = new Map<string, Monitor>();
  private readonly pools = new Map<string, Awaited<ReturnType<typeof loadPool>>>();
  private readonly params: StrategyParams;

  constructor(
    private readonly connection: Connection,
    private readonly wallet: Keypair,
    private readonly config: AppConfig,
    private readonly store: StateStore,
    private readonly notifier: TelegramNotifier,
    private readonly executor: LevelExecutor,
    private readonly reverseExecutor: ReverseExecutor,
    private readonly pendingReAddHandler: PendingReAddHandler,
  ) {
    this.params = {
      stepPct: config.stepPct,
      maxSteps: config.maxSteps,
      triggerMode: config.triggerMode,
      reverseFlipEnabled: config.reverseFlip.enabled,
    };
  }

  /** Fetch fresh wallet positions (FR-2.1, no cache). */
  listPositions(): Promise<WalletPosition[]> {
    return listWalletPositions(this.connection, this.wallet.publicKey, this.config.tokenNames);
  }

  isActive(positionAddress: string): boolean {
    return this.monitors.has(positionAddress);
  }

  activeCount(): number {
    return this.monitors.size;
  }

  /**
   * Activate flip for a position (button toggle, FR-8.4). Validates the
   * position still exists on chain, initializes the reference price
   * (upper bin, FR-2.3), persists, and starts the monitor loop.
   * Idempotent: activating an already-active position is a no-op (FR-8.8).
   */
  async activate(positionAddress: string): Promise<void> {
    if (this.monitors.has(positionAddress)) return;
    const positions = await this.listPositions();
    const found = positions.find((p) => p.positionAddress === positionAddress);
    if (!found) throw new Error(`Position not found in wallet: ${positionAddress}`);
    if (found.upperBinPrice === null) {
      throw new Error(`Position ${positionAddress} has no upper bin price (empty position?)`);
    }

    const sm = new CycleStateMachine(this.store, positionAddress);
    // Reference refresh: on first activate, or if the position's upper bin
    // changed on chain since the state was written (FR-2.3).
    const ps = this.store.getPositionState(positionAddress);
    if (ps.upperBinId !== found.upperBinId || ps.upperBinPrice === "0") {
      sm.setUpperBin(found.upperBinId, found.upperBinPrice);
    }

    this.store.setActive(positionAddress, true);
    const monitor: Monitor = {
      poolAddress: found.poolAddress,
      sm,
      stopped: false,
      lowerBinId: found.lowerBinId,
      upperBinId: found.upperBinId,
      pairLabel: `${found.tokenXSymbol}/${found.tokenYSymbol}`,
      baseSymbol: found.tokenXSymbol,
      quoteSymbol: found.tokenYSymbol,
      baseDecimals: found.tokenXDecimals,
      quoteDecimals: found.tokenYDecimals,
      maxStepsAlerted: false,
      sweepStreak: null,
      sweepPendingLogged: false,
    };
    this.monitors.set(positionAddress, monitor);
    logAction("flipActivated", {
      positionAddress,
      poolAddress: found.poolAddress,
      upperBinPrice: sm.getUpperBinPrice(),
      lastLevel: sm.lastLevel,
    });
    void this.monitorLoop(positionAddress, monitor);
  }

  /** Deactivate flip for one position (FR-8.8, idempotent). */
  deactivate(positionAddress: string): boolean {
    const monitor = this.monitors.get(positionAddress);
    if (!monitor) return false;
    monitor.stopped = true;
    this.monitors.delete(positionAddress);
    this.store.setActive(positionAddress, false);
    logAction("flipDeactivated", { positionAddress });
    return true;
  }

  /** Deactivate everything (/stop, FR-8.5). Returns number stopped. */
  stopAll(): number {
    let n = 0;
    for (const address of [...this.monitors.keys()]) {
      this.deactivate(address);
      n++;
    }
    return n;
  }

  /** Status snapshot for /status (FR-8.6). */
  status(): Array<{
    positionAddress: string;
    poolAddress: string;
    pairLabel: string;
    lastLevel: number;
    executedLevels: readonly number[];
    phase: string;
    upperBinPrice: string;
  }> {
    return [...this.monitors.entries()].map(([address, m]) => ({
      positionAddress: address,
      poolAddress: m.poolAddress,
      pairLabel: m.pairLabel,
      lastLevel: m.sm.lastLevel,
      executedLevels: m.sm.executedLevels,
      phase: m.sm.currentPhase,
      upperBinPrice: m.sm.getUpperBinPrice(),
    }));
  }

  /** Restart recovery (FR-8.7): resume monitoring persisted active positions. */
  async resumePersisted(): Promise<number> {
    let resumed = 0;
    for (const address of this.store.activePositions) {
      try {
        await this.activate(address);
        resumed++;
      } catch (err: unknown) {
        // Position gone on chain or fetch failed — drop it from active list.
        logger.warn({ err: String(err), positionAddress: address }, "resumeFailed");
        this.store.setActive(address, false);
      }
    }
    return resumed;
  }

  private async getPool(poolAddress: string) {
    let pool = this.pools.get(poolAddress);
    if (!pool) {
      pool = await loadPool(this.connection, poolAddress);
      this.pools.set(poolAddress, pool);
    }
    return pool;
  }

  /**
   * On-chain estimates of the amounts that WILL be withdrawn (and re-added):
   * base (X) for a level, quote (Y) for a reverse flip. Best-effort — a fetch
   * failure yields "n/a" (never blocks the trigger).
   */
  private async estimateAmounts(
    poolAddress: string,
    positionAddress: string,
    activeBinId: number,
  ): Promise<{ amountX: string; amountY: string }> {
    try {
      const pool = await this.getPool(poolAddress);
      const position = await pool.getPosition(toPubkey(positionAddress, "position"));
      const d = position.positionData;
      return {
        amountX: baseTokenRemaining(d, activeBinId),
        amountY: quoteTokenRemaining(d, activeBinId),
      };
    } catch (err: unknown) {
      logger.warn({ err: String(err), positionAddress }, "estimateAmountsFailed");
      return { amountX: "n/a", amountY: "n/a" };
    }
  }

  private async monitorLoop(positionAddress: string, monitor: Monitor): Promise<void> {
    while (!monitor.stopped) {
      await sleep(this.config.pollIntervalMs);
      if (monitor.stopped) return;
      try {
        await this.tick(positionAddress, monitor);
      } catch (err: unknown) {
        logger.error({ err: String(err), positionAddress }, "monitorTickFailed");
      }
    }
  }

  private async tick(positionAddress: string, monitor: Monitor): Promise<void> {
    // Retry a half-flip FIRST (withdraw confirmed, re-add pending): the
    // withdrawn tokens sit idle in the wallet while this record exists, so
    // completing it takes priority over any new level decision. No phase
    // transitions here — the phase machine guards the full flip sequence;
    // this path is exclusive with it because the tick returns below.
    const pending = monitor.sm.pendingReAdd;
    if (pending !== null) {
      logAction("pendingReAddRetry", {
        positionAddress,
        level: pending.level,
        side: pending.side,
      });
      try {
        await this.pendingReAddHandler(monitor.poolAddress, positionAddress, pending);
        logAction("pendingReAddCompleted", { positionAddress, level: pending.level });
      } catch (err: unknown) {
        // Keep the record and stay active — retried on the next tick.
        logger.error({ err: String(err), positionAddress, level: pending.level }, "pendingReAddFailed");
        this.notifier.send(
          `⏳ *Level ${pending.level} re-add still pending (retry scheduled)*\nposition: \`${positionAddress}\`\nside: ${pending.side}\n\`${String(err)}\``,
        );
      }
      return;
    }

    const pool = await this.getPool(monitor.poolAddress);
    const activeBin = await pool.getActiveBin();
    const currentPrice = activeBin.pricePerToken;
    const upperBinPrice = monitor.sm.getUpperBinPrice();

    const decision: StrategyDecision = decide(
      currentPrice,
      upperBinPrice,
      activeBin.binId,
      monitor.lowerBinId,
      monitor.upperBinId,
      this.params,
      monitor.sm,
    );

    // Sweep validation (FR-10): a tx-executing trigger must hold N consecutive
    // polls before executing; any other decision resets the streak (FR-10.2).
    if (decision.action === "EXECUTE_LEVEL" || decision.action === "REVERSE_LEVEL") {
      const trigger = {
        action: decision.action as TriggerAction,
        level: decision.level as number,
      };
      const confirmations = this.config.sweepValidation.confirmations;
      const { streak, confirmed } = updateSweepStreak(monitor.sweepStreak, trigger, confirmations);
      // A new (action, level) streak restarts the pending log gate (FR-10.4).
      if (streak !== null && streak.count === 1) monitor.sweepPendingLogged = false;
      monitor.sweepStreak = streak;
      if (!confirmed) {
        // FR-10.4: log once per streak, no notification spam.
        if (!monitor.sweepPendingLogged) {
          monitor.sweepPendingLogged = true;
          logAction("sweepPending", {
            positionAddress,
            action: trigger.action,
            level: trigger.level,
            count: streak?.count ?? 0,
            confirmations,
          });
        }
        return;
      }
      monitor.sweepPendingLogged = false;
    } else {
      monitor.sweepStreak = null;
      monitor.sweepPendingLogged = false;
    }

    if (decision.action === "MONITOR") {
      // Price back above the maxSteps limit — allow a fresh alert if it dips again.
      monitor.maxStepsAlerted = false;
      return;
    }

    if (decision.action === "MAX_STEPS_EXCEEDED") {
      // Alert once per exceeded episode; the loop keeps ticking (FR-6.2).
      if (monitor.maxStepsAlerted) return;
      monitor.maxStepsAlerted = true;
      const limit =
        decision.thresholdBinId !== null
          ? `bin \`${decision.thresholdBinId}\``
          : `\`${decision.levelPrice}\``;
      this.notifier.send(
        `⚠️ *maxSteps exceeded*\nposition: \`${positionAddress}\`\nprice: \`${currentPrice}\` (below ${limit}) — monitoring only`,
      );
      return;
    }

    // REVERSE_LEVEL (FR-9): price recovered past the last executed level —
    // withdraw the quote side and flip back. Guarded like EXECUTE_LEVEL.
    if (decision.action === "REVERSE_LEVEL") {
      if (monitor.sm.currentPhase !== "IDLE") return;
      const level = decision.level as number;
      const est = await this.estimateAmounts(monitor.poolAddress, positionAddress, activeBin.binId);
      const exec: ReverseExecution = {
        positionAddress,
        poolAddress: monitor.poolAddress,
        level,
        levelPrice: decision.levelPrice,
        thresholdBinId: decision.thresholdBinId,
        pctOfUpper: decision.pctOfUpper,
        currentPrice,
        activeBinId: activeBin.binId,
        minBinId: decision.minBinId as number,
        maxBinId: decision.maxBinId as number,
        pairLabel: monitor.pairLabel,
        quoteSymbol: monitor.quoteSymbol,
        quoteDecimals: monitor.quoteDecimals,
        withdrawAmountY: est.amountY,
      };
      const triggerDesc =
        exec.thresholdBinId !== null
          ? `bin \`${exec.activeBinId}\` > \`${exec.thresholdBinId}\``
          : `\`${currentPrice}\` > \`${exec.levelPrice}\``;
      logAction("reverseFlipTriggered", {
        positionAddress,
        level,
        levelPrice: exec.levelPrice,
        thresholdBinId: exec.thresholdBinId,
        triggerMode: this.params.triggerMode,
        currentPrice,
        pctOfUpper: exec.pctOfUpper,
        dryRun: this.config.dryRun,
      });
      this.notifier.send(
        `📈 *Reverse flip level ${level}* — *${exec.pairLabel}*\nposition: \`${positionAddress}\`\ntrigger: ${triggerDesc}\nprice: \`${currentPrice}\` (\`${exec.pctOfUpper}%\` of upper bin)\nwithdraw & re-add ≈ *${formatAmount(exec.withdrawAmountY, exec.quoteDecimals)} ${exec.quoteSymbol}*`,
      );

      monitor.sm.transition("TRIGGERED");
      try {
        monitor.sm.transition("WITHDRAWING");
        await this.reverseExecutor(exec);
        monitor.sm.transition("RE_ADDING");
        monitor.sm.completeReverse(level); // rollback level (FR-9.4) + reverse guard (FR-9.5)
        logAction("reverseFlipCompleted", { positionAddress, level });
      } catch (err: unknown) {
        logger.error({ err: String(err), positionAddress, level }, "reverseFlipFailed");
        this.notifier.send(
          `❌ *Reverse flip level ${level} failed — flip STOPPED (FR-9.6)*\nposition: \`${positionAddress}\`\n\`${String(err)}\``,
        );
        monitor.sm.transition("IDLE"); // release lock; reverse not applied
        // Half-flip guard: if the withdraw already succeeded and a re-add is
        // pending, keep the monitor running to retry the re-add next tick.
        if (monitor.sm.pendingReAdd === null) this.deactivate(positionAddress);
      }
      return;
    }

    // EXECUTE_LEVEL — guarded by the state machine (FR-5.2).
    if (monitor.sm.currentPhase !== "IDLE") return;
    const est = await this.estimateAmounts(monitor.poolAddress, positionAddress, activeBin.binId);
    const exec: LevelExecution = {
      positionAddress,
      poolAddress: monitor.poolAddress,
      level: decision.level as number,
      levelPrice: decision.levelPrice,
      thresholdBinId: decision.thresholdBinId,
      pctOfUpper: decision.pctOfUpper,
      currentPrice,
      activeBinId: activeBin.binId,
      minBinId: decision.minBinId as number,
      maxBinId: decision.maxBinId as number,
      pairLabel: monitor.pairLabel,
      baseSymbol: monitor.baseSymbol,
      baseDecimals: monitor.baseDecimals,
      quoteSymbol: monitor.quoteSymbol,
      quoteDecimals: monitor.quoteDecimals,
      withdrawAmountX: est.amountX,
      withdrawAmountY: est.amountY,
    };
    const triggerDesc =
      exec.thresholdBinId !== null
        ? `bin \`${exec.activeBinId}\` ≤ \`${exec.thresholdBinId}\``
        : `\`${exec.levelPrice}\``;
    logAction("levelTriggered", {
      positionAddress,
      level: exec.level,
      levelPrice: exec.levelPrice,
      thresholdBinId: exec.thresholdBinId,
      triggerMode: this.params.triggerMode,
      currentPrice,
      pctOfUpper: exec.pctOfUpper,
      dryRun: this.config.dryRun,
      estimatedWithdrawX: exec.withdrawAmountX,
    });
    this.notifier.send(
      `📉 *Level ${exec.level} reached* — *${exec.pairLabel}*\nposition: \`${positionAddress}\`\ntrigger: ${triggerDesc}\nprice: \`${currentPrice}\` (\`${exec.pctOfUpper}%\` of upper bin)\nwithdraw & re-add ≈ *${formatAmount(exec.withdrawAmountX, exec.baseDecimals)} ${exec.baseSymbol}*`,
    );

    monitor.sm.transition("TRIGGERED");
    try {
      monitor.sm.transition("WITHDRAWING");
      await this.executor(exec);
      monitor.sm.transition("RE_ADDING");
      monitor.sm.completeLevel(exec.level);
      // Level re-executed after a reverse → the reverse guard may arm again (FR-9.5).
      monitor.sm.clearReverseGuard();
      logAction("levelCompleted", { positionAddress, level: exec.level });
    } catch (err: unknown) {
      logger.error({ err: String(err), positionAddress, level: exec.level }, "levelExecutionFailed");
      this.notifier.send(
        `❌ *Level ${exec.level} failed — flip STOPPED (FR-3.6)*\nposition: \`${positionAddress}\`\n\`${String(err)}\``,
      );
      monitor.sm.transition("IDLE"); // release lock; level not marked executed
      // Total failure stops the cycle for this position (FR-3.6): the level
      // is NOT marked executed, so re-activating will retry the same level.
      // Exception: a half-flip (withdraw done, re-add pending) must not
      // deactivate — the pending re-add is retried on the next tick.
      if (monitor.sm.pendingReAdd === null) this.deactivate(positionAddress);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
