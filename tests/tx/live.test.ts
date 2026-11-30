import { describe, expect, it, vi, beforeEach } from "vitest";
import { BN } from "bn.js";
import { Keypair } from "@solana/web3.js";
import type DLMM from "@meteora-ag/dlmm";
import { loadSdkModule } from "../../src/dlmm/sdk.ts";
import type { Connection } from "@solana/web3.js";
import { toPubkey } from "../../src/utils/solana.ts";
import type { LevelExecution } from "../../src/strategy/monitor.ts";
import type { TelegramNotifier } from "../../src/notify/telegram.ts";
import type { AppConfig } from "../../src/config/schema.ts";

const { loadPoolMock, signAndSendMock, balanceMock } = vi.hoisted(() => ({
  loadPoolMock: vi.fn(),
  signAndSendMock: vi.fn(),
  balanceMock: vi.fn(),
}));

vi.mock("../../src/dlmm/pool.ts", () => ({ loadPool: loadPoolMock }));
vi.mock("../../src/tx/send.ts", () => ({ signAndSend: signAndSendMock }));
vi.mock("../../src/utils/solana.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/utils/solana.ts")>();
  return { ...actual, getWalletTokenBalance: balanceMock, getWalletBalanceForMint: balanceMock };
});

import { liveExecutor, retryPendingReAdd } from "../../src/tx/live.ts";
import { StateStore, type PendingReAdd } from "../../src/state/persistence.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const POSITION = "6ocDFefJrq5EcfoYtKQEEQPUkgHZa5bRTnbw8uSDuhcK";
const POOL = "4e9ismoKcsCpFqKmSsVvGdVZLp8cyKzz7wLwr1HqoXFM";

function fakePool(activeBinId: number, baseAmount: string, activeBinAfterWithdraw = activeBinId) {
  const positionData = {
    lowerBinId: 100,
    upperBinId: 120,
    positionBinData: [
      { binId: 110, positionXAmount: baseAmount },
      { binId: 120, positionXAmount: "0" },
    ],
  };
  return {
    // 1st call (pre-withdraw) → activeBinId; after refetchStates → rebound value
    getActiveBin: vi
      .fn()
      .mockResolvedValueOnce({ binId: activeBinId, pricePerToken: "80" })
      .mockResolvedValue({ binId: activeBinAfterWithdraw, pricePerToken: "80" }),
    getPosition: vi.fn().mockResolvedValue({ publicKey: toPubkey(POSITION, "position"), positionData }),
    removeLiquidity: vi.fn().mockResolvedValue([{}]),
    addLiquidityByStrategy: vi.fn().mockResolvedValue({}),
    refetchStates: vi.fn().mockResolvedValue(undefined),
    lbPair: { binStep: 100 },
    tokenX: { mint: { address: toPubkey(POOL, "pool") } },
  } as unknown as DLMM & Record<string, ReturnType<typeof vi.fn>>;
}

function deps(pool: DLMM, sendResult: string[] | Error, balance: string = "25") {
  signAndSendMock.mockReset();
  balanceMock.mockReset().mockResolvedValue(new BN(balance));
  if (sendResult instanceof Error) {
    signAndSendMock.mockRejectedValueOnce(sendResult);
    signAndSendMock.mockResolvedValue(["sig-next"]);
  } else {
    signAndSendMock.mockResolvedValue(sendResult);
  }
  const notifier = { send: vi.fn() } as unknown as TelegramNotifier;
  const dir = mkdtempSync(join(tmpdir(), "ba_flip_live_"));
  const store = new StateStore(join(dir, "state.json"), { activePositions: [], positions: {} });
  return {
    notifier,
    configDeps: {
      connection: {} as Connection,
      wallet: Keypair.generate(),
      config: { txMaxRetries: 2, slippageBps: 100, tokenNames: {}, reverseFlip: { strategy: "bidask", hybridBidAskPct: 50 } } as unknown as AppConfig,
      notifier,
      store,
    },
    pool,
  };
}

const EXEC: LevelExecution = {
  positionAddress: POSITION,
  poolAddress: POOL,
  level: 1,
  levelPrice: "80",
  thresholdBinId: null,
  pctOfUpper: "80.00",
  currentPrice: "79.5",
  activeBinId: 105,
  minBinId: 106,
  maxBinId: 120,
  pairLabel: "TEST/SOL",
  baseSymbol: "TEST",
  baseDecimals: 6,
  quoteSymbol: "SOL",
  quoteDecimals: 9,
  withdrawAmountX: "25",
  withdrawAmountY: "0",
};

describe("liveExecutor (T-4.1/T-4.2 integration)", () => {
  beforeEach(() => {
    loadPoolMock.mockReset();
  });

  it("withdraws all base-side liquidity then re-adds it to the same position", async () => {
    const pool = fakePool(105, "25");
    const { configDeps, notifier } = deps(pool, ["sig-a", "sig-b"]);
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.removeLiquidity).toHaveBeenCalledWith(
      expect.objectContaining({ fromBinId: 106, toBinId: 120, bps: new BN(10_000), shouldClaimAndClose: false }),
    );
    expect(pool.addLiquidityByStrategy).toHaveBeenCalledWith(
      expect.objectContaining({
        totalXAmount: new BN(25),
        totalYAmount: new BN(0),
        strategy: {
          minBinId: 106,
          maxBinId: 120,
          strategyType: loadSdkModule().StrategyType.BidAsk,
          singleSidedX: true,
        },
      }),
    );
    expect(signAndSendMock).toHaveBeenCalledTimes(2);
    expect(notifier.send).toHaveBeenCalledTimes(2);
  });

  it("skips the level (no tx) when there is no base liquidity left", async () => {
    const pool = fakePool(105, "0");
    const { configDeps, notifier } = deps(pool, ["sig"]);
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.removeLiquidity).not.toHaveBeenCalled();
    expect(signAndSendMock).not.toHaveBeenCalled();
    expect(notifier.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifier.send).mock.calls[0][0]).toContain("no base liquidity left");
  });

  it("caps the re-add amount to the wallet's actual X balance", async () => {
    const pool = fakePool(105, "25");
    const { configDeps, notifier } = deps(pool, ["sig-a", "sig-b"], "24");
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.addLiquidityByStrategy).toHaveBeenCalledWith(
      expect.objectContaining({ totalXAmount: new BN(24) }),
    );
    const messages = vi.mocked(notifier.send).mock.calls.map((c) => c[0]);
    expect(messages.some((m) => m.includes("capped to wallet balance"))).toBe(true);
    expect(signAndSendMock).toHaveBeenCalledTimes(2);
  });

  it("skips the re-add when the wallet X balance is 0 after withdraw", async () => {
    const pool = fakePool(105, "25");
    const { configDeps } = deps(pool, ["sig-a"], "0");
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.addLiquidityByStrategy).not.toHaveBeenCalled();
    expect(signAndSendMock).toHaveBeenCalledTimes(1); // withdraw only
  });

  it("recomputes the re-add range from the fresh active bin when price rebounds mid-level", async () => {
    const pool = fakePool(105, "25", 115);
    const { configDeps } = deps(pool, ["sig-a", "sig-b"]);
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.addLiquidityByStrategy).toHaveBeenCalledWith(
      expect.objectContaining({
        strategy: expect.objectContaining({ minBinId: 116, maxBinId: 120 }),
      }),
    );
  });

  it("skips the re-add safely when the price rebounds above the position range", async () => {
    const pool = fakePool(105, "25", 125);
    const { configDeps, notifier } = deps(pool, ["sig-a"]);
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(pool.addLiquidityByStrategy).not.toHaveBeenCalled();
    expect(signAndSendMock).toHaveBeenCalledTimes(1); // withdraw only
    expect(vi.mocked(notifier.send).mock.calls.some((c) => c[0].includes("rebounded"))).toBe(true);
  });

  it("propagates send failures so the engine stops the cycle (FR-3.6)", async () => {
    const pool = fakePool(105, "25");
    const { configDeps } = deps(pool, new Error("send failed"));
    loadPoolMock.mockResolvedValue(pool);

    await expect(liveExecutor(configDeps)(EXEC)).rejects.toThrow("send failed");
  });

  it("persists pendingReAdd after withdraw success + re-add failure (half-flip)", async () => {
    const pool = fakePool(105, "25");
    // First signAndSend (withdraw) succeeds, second (re-add) fails.
    const { configDeps } = deps(pool, ["sig-a"]);
    signAndSendMock.mockReset();
    signAndSendMock.mockResolvedValueOnce(["sig-a"]);
    signAndSendMock.mockRejectedValueOnce(new Error("Blockhash not found"));
    loadPoolMock.mockResolvedValue(pool);

    await expect(liveExecutor(configDeps)(EXEC)).rejects.toThrow("Blockhash not found");

    const pending = configDeps.store.getPositionState(POSITION).pendingReAdd;
    expect(pending).not.toBeNull();
    expect(pending?.side).toBe("base");
    expect(pending?.level).toBe(1);
    expect(pending?.amount).toBe("25");
    expect(pending?.lowerBinId).toBe(100);
    expect(pending?.upperBinId).toBe(120);
    expect(pending?.withdrawSignatures).toEqual(["sig-a"]);
  });

  it("clears pendingReAdd after the full flip succeeds", async () => {
    const pool = fakePool(105, "25");
    const { configDeps } = deps(pool, ["sig-a", "sig-b"]);
    loadPoolMock.mockResolvedValue(pool);

    await liveExecutor(configDeps)(EXEC);

    expect(configDeps.store.getPositionState(POSITION).pendingReAdd).toBeNull();
  });

  it("retryPendingReAdd re-adds only (no withdraw) and clears the record", async () => {
    const pool = fakePool(105, "25");
    const { configDeps } = deps(pool, ["sig-retry"]);
    const pending: PendingReAdd = {
      side: "base",
      level: 1,
      amount: "25",
      lowerBinId: 100,
      upperBinId: 120,
      priceAtWithdraw: "79.5",
      withdrawSignatures: ["sig-a"],
    };
    loadPoolMock.mockResolvedValue(pool);

    await retryPendingReAdd(configDeps, POOL, POSITION, pending);

    expect(pool.removeLiquidity).not.toHaveBeenCalled();
    expect(pool.addLiquidityByStrategy).toHaveBeenCalledWith(
      expect.objectContaining({ totalXAmount: new BN(25) }),
    );
    expect(configDeps.store.getPositionState(POSITION).pendingReAdd).toBeNull();
  });
});
