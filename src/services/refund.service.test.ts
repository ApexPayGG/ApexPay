import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { RefundCoveredBy, type MarketplaceCharge, type PrismaClient } from "@prisma/client";
import {
  allocateRefundCostConnectedOnly,
  allocateRefundCostSplit,
  getMarketplacePlatformUserId,
  REFUND_WINDOW_DAYS,
  RefundAmountExceededError,
  RefundService,
  RefundWindowExpiredError,
  ChargeAlreadyFullyRefundedError,
  validateRefundEligibility,
} from "./refund.service.js";
import { IdempotencyConflictError } from "./marketplace-charge.service.js";

describe("allocateRefundCostSplit", () => {
  it("dzieli koszt proporcjonalnie do P i subkont (suma = kwota zwrotu)", () => {
    const ca = new Map([
      ["ca1", 50n],
      ["ca2", 40n],
    ]);
    const { platformDebit, perConnectedAccount } = allocateRefundCostSplit(
      100n,
      100n,
      10n,
      ca,
    );
    expect(platformDebit).toBe(10n);
    expect(perConnectedAccount.get("ca1")).toBe(50n);
    expect(perConnectedAccount.get("ca2")).toBe(40n);
  });
});

describe("allocateRefundCostConnectedOnly", () => {
  it("rozdziela zwrot tylko między subkonta", () => {
    const m = allocateRefundCostConnectedOnly(
      100n,
      new Map([
        ["a", 60n],
        ["b", 40n],
      ]),
    );
    expect(m.get("a")).toBe(60n);
    expect(m.get("b")).toBe(40n);
  });
});

describe("validateRefundEligibility", () => {
  const baseCharge: MarketplaceCharge = {
    id: "ch1",
    debitUserId: "int1",
    integratorUserId: "int1",
    amountCents: 1000n,
    currency: "PLN",
    idempotencyKey: "ik",
    createdAt: new Date(),
  };

  const prisma = {
    refund: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amount: null } }),
    },
    connectedAccount: {
      findUnique: vi.fn().mockResolvedValue({ id: "ca1" }),
    },
  } as unknown as PrismaClient;

  beforeEach(() => {
    vi.mocked(prisma.refund.aggregate).mockResolvedValue({ _sum: { amount: null } });
    vi.mocked(prisma.connectedAccount.findUnique).mockResolvedValue({ id: "ca1" });
  });

  it("rzuca RefundWindowExpiredError po 181 dniach", async () => {
    const old = new Date(Date.now() - (REFUND_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000);
    await expect(
      validateRefundEligibility(prisma, {
        charge: { ...baseCharge, createdAt: old },
        integratorUserId: "int1",
        refundAmount: 100n,
        coveredBy: RefundCoveredBy.PLATFORM,
        composition: { platformCents: 1000n, connectedCredits: new Map() },
      }),
    ).rejects.toBeInstanceOf(RefundWindowExpiredError);
  });

  it("rzuca RefundAmountExceededError gdy suma zwrotów przekroczy charge", async () => {
    vi.mocked(prisma.refund.aggregate).mockResolvedValue({ _sum: { amount: 900n } });
    await expect(
      validateRefundEligibility(prisma, {
        charge: baseCharge,
        integratorUserId: "int1",
        refundAmount: 200n,
        coveredBy: RefundCoveredBy.PLATFORM,
        composition: { platformCents: 500n, connectedCredits: new Map([["ca1", 500n]]) },
      }),
    ).rejects.toBeInstanceOf(RefundAmountExceededError);
  });

  it("rzuca ChargeAlreadyFullyRefundedError gdy już zwrócono 100%", async () => {
    vi.mocked(prisma.refund.aggregate).mockResolvedValue({ _sum: { amount: 1000n } });
    await expect(
      validateRefundEligibility(prisma, {
        charge: baseCharge,
        integratorUserId: "int1",
        refundAmount: 1n,
        coveredBy: RefundCoveredBy.PLATFORM,
        composition: { platformCents: 1000n, connectedCredits: new Map() },
      }),
    ).rejects.toBeInstanceOf(ChargeAlreadyFullyRefundedError);
  });

  it("pozwala na dwa częściowe zwroty w granicy kwoty (500 + 500 = 1000)", async () => {
    vi.mocked(prisma.refund.aggregate).mockResolvedValueOnce({ _sum: { amount: null } });
    await validateRefundEligibility(prisma, {
      charge: baseCharge,
      integratorUserId: "int1",
      refundAmount: 500n,
      coveredBy: RefundCoveredBy.PLATFORM,
      composition: { platformCents: 1000n, connectedCredits: new Map() },
    });

    vi.mocked(prisma.refund.aggregate).mockResolvedValueOnce({ _sum: { amount: 500n } });
    await validateRefundEligibility(prisma, {
      charge: baseCharge,
      integratorUserId: "int1",
      refundAmount: 500n,
      coveredBy: RefundCoveredBy.PLATFORM,
      composition: { platformCents: 1000n, connectedCredits: new Map() },
    });
  });
});

describe("RefundService.createRefund — cap pod blokadą charge", () => {
  const charge: MarketplaceCharge = {
    id: "ch_cap",
    debitUserId: "payer",
    integratorUserId: "int1",
    amountCents: 1000n,
    currency: "PLN",
    idempotencyKey: "charge-ik",
    fraudCheckId: null,
    createdAt: new Date(),
  };

  function redisOk() {
    return {
      set: vi.fn().mockResolvedValue("OK"),
      del: vi.fn().mockResolvedValue(1),
    };
  }

  beforeEach(() => {
    vi.stubEnv("APEXPAY_PLATFORM_USER_ID", "plat_1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("nie księguje drugiego pełnego zwrotu, gdy suma w transakcji już pokrywa charge", async () => {
    const walletUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 1000n } }),
      },
      wallet: {
        findUnique: vi.fn(),
        update: walletUpdate,
      },
    };
    const prisma = {
      marketplaceCharge: {
        findUnique: vi.fn().mockResolvedValue(charge),
      },
      transaction: {
        findMany: vi.fn().mockResolvedValue([
          { referenceId: "mkt:ch_cap:credit:platform", amount: 1000n },
        ]),
      },
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: null } }),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const redis = redisOk();
    const service = new RefundService(prisma as unknown as PrismaClient);

    await expect(
      service.createRefund({
        redis: redis as never,
        integratorUserId: "int1",
        chargeId: "ch_cap",
        amount: 1000n,
        coveredBy: RefundCoveredBy.PLATFORM,
        idempotencyKey: "refund-b",
        initiatedBy: "int1",
      }),
    ).rejects.toBeInstanceOf(ChargeAlreadyFullyRefundedError);

    expect(tx.$executeRaw).toHaveBeenCalled();
    expect(tx.refund.aggregate).toHaveBeenCalled();
    expect(walletUpdate).not.toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalled();
  });

  it("nie księguje zwrotu, gdy suma w transakcji przekroczyłaby charge", async () => {
    const walletUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 600n } }),
      },
      wallet: { update: walletUpdate },
    };
    const prisma = {
      marketplaceCharge: {
        findUnique: vi.fn().mockResolvedValue(charge),
      },
      transaction: {
        findMany: vi.fn().mockResolvedValue([
          { referenceId: "mkt:ch_cap:credit:platform", amount: 1000n },
        ]),
      },
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: null } }),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const service = new RefundService(prisma as unknown as PrismaClient);

    await expect(
      service.createRefund({
        redis: redisOk() as never,
        integratorUserId: "int1",
        chargeId: "ch_cap",
        amount: 500n,
        coveredBy: RefundCoveredBy.PLATFORM,
        idempotencyKey: "refund-partial",
        initiatedBy: "int1",
      }),
    ).rejects.toBeInstanceOf(RefundAmountExceededError);

    expect(walletUpdate).not.toHaveBeenCalled();
  });

  it("księguje zwrot, gdy suma w transakcji mieści się w kwocie charge", async () => {
    const walletUpdate = vi.fn().mockResolvedValue({});
    const txCreate = vi.fn().mockResolvedValue({});
    const refundCreate = vi.fn().mockImplementation(async ({ data }: { data: { id: string } }) => ({
      id: data.id,
      chargeId: charge.id,
      amount: 400n,
      currency: "PLN",
      status: "SUCCEEDED",
      coveredBy: RefundCoveredBy.PLATFORM,
      reason: null,
      initiatedBy: "int1",
      idempotencyKey: "refund-ok",
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: 0n } }),
        create: refundCreate,
      },
      wallet: {
        findUnique: vi.fn().mockResolvedValue({ id: "wal_1" }),
        update: walletUpdate,
      },
      transaction: { create: txCreate },
      webhookOutbox: { create: vi.fn().mockResolvedValue({ id: "wo_1" }) },
    };
    const prisma = {
      marketplaceCharge: {
        findUnique: vi.fn().mockResolvedValue(charge),
      },
      transaction: {
        findMany: vi.fn().mockResolvedValue([
          { referenceId: "mkt:ch_cap:credit:platform", amount: 1000n },
        ]),
      },
      refund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amount: null } }),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const service = new RefundService(prisma as unknown as PrismaClient);

    const result = await service.createRefund({
      redis: redisOk() as never,
      integratorUserId: "int1",
      chargeId: "ch_cap",
      amount: 400n,
      coveredBy: RefundCoveredBy.PLATFORM,
      idempotencyKey: "refund-ok",
      initiatedBy: "int1",
    });

    expect(result.refund.amount).toBe(400n);
    expect(walletUpdate).toHaveBeenCalledWith({
      where: { id: "wal_1" },
      data: { balance: { increment: 400n } },
    });
  });
});

describe("RefundService.createRefund — idempotencja Redis", () => {
  it("gdy SET NX nie ustawi klucza → IdempotencyConflictError (bez del Redis)", async () => {
    const redis = {
      set: vi.fn().mockResolvedValue(null),
      del: vi.fn(),
    };
    const service = new RefundService({} as PrismaClient);
    await expect(
      service.createRefund({
        redis: redis as never,
        integratorUserId: "u1",
        chargeId: "c1",
        amount: 1n,
        coveredBy: RefundCoveredBy.PLATFORM,
        idempotencyKey: "idem-duplicate",
        initiatedBy: "u1",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(redis.del).not.toHaveBeenCalled();
  });
});

describe("getMarketplacePlatformUserId", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("zwraca APEXPAY_PLATFORM_USER_ID gdy ustawione", () => {
    vi.stubEnv("APEXPAY_PLATFORM_USER_ID", "plat_env_1");
    vi.stubEnv("SAFE_TAXI_PLATFORM_USER_ID", "plat_taxi");
    expect(getMarketplacePlatformUserId()).toBe("plat_env_1");
  });
});
