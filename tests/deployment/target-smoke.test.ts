import { smokeCoinbase } from "@/deployment/provider-smoke";
import { createFixtureMarketDataProvider, setMarketDataProvider } from "@/lib/market-data-provider";
import {
  cronSecretBinding,
  extractSessionCookie,
  runTargetSmoke,
  validateImageDigest,
  validateReleaseSha,
  validateTargetBaseUrl,
} from "@/deployment/target-smoke";

it("requires the runtime history length and reports the actual complete candle count", async () => {
  const provider = createFixtureMarketDataProvider(Array(101).fill(2000));
  const restore = setMarketDataProvider(provider);
  try {
    await expect(smokeCoinbase()).resolves.toMatchObject({ completeCandleCount: 100 });
    provider.getEthFourHourCandles = createFixtureMarketDataProvider(Array(99).fill(2000)).getEthFourHourCandles;
    await expect(smokeCoinbase()).rejects.toThrow("100 complete");
  } finally {
    restore();
  }
});

const TEST_RELEASE_SHA = "c0e4ed2724a9880d5a5dfcdf954490f2d86e8e2f";
const TEST_IMAGE_DIGEST =
  "sha256:d32ebcff1be028d183b8ba7ce4e1506b0adf3a7a90b02d5c6a202fabceaf1e68";
const TEST_APPROVAL_SECRET = "approval-secret-of-sufficient-length-x";

const successfulFetch: typeof fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input
        : input.url,
  );
  const headers = new Headers(init?.headers);
  if (url.pathname === "/api/agent/status") {
    return headers.has("x-cron-secret")
      ? Response.json({
          rolloutMode: "disabled",
          databaseBinding: headers.has("x-database-challenge")
            ? true
            : null,
        })
      : Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (url.pathname === "/api/agent/run") {
    if (!headers.has("x-cron-secret")) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (
      headers.get("x-krypto-mode-probe") === "no-mutation" &&
      headers.get("x-required-rollout-mode") === "paper"
    ) {
      return Response.json(
        {
          error: "Rollout mode changed before the run started",
          expectedMode: "paper",
          actualMode: "disabled",
        },
        { status: 409 },
      );
    }
    return headers.get("x-required-rollout-mode") === "disabled"
      ? Response.json({ action: "disabled" })
      : Response.json({ error: "Invalid mode" }, { status: 400 });
  }
  if (url.pathname === "/api/auth/login") {
    return Response.json(
      { success: true },
      {
        headers: {
          "set-cookie":
            "krypto-admin-token=token-value; Path=/; HttpOnly; SameSite=Lax",
        },
      },
    );
  }
  if (url.pathname === "/admin") {
    return new Response("admin", {
      status: headers.has("cookie") ? 200 : 401,
    });
  }
  if (url.pathname === "/api/admin/run-agent") {
    return headers.has("cookie") &&
      headers.get("x-required-rollout-mode") === "disabled"
      ? Response.json({ action: "disabled" })
      : Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (url.pathname === "/api/auth/logout") {
    return new Response(null, {
      status: 303,
      headers: {
        "set-cookie":
          "krypto-admin-token=; Path=/; Max-Age=0; HttpOnly",
      },
    });
  }
  if (url.pathname === "/api/agent/daily-summary") {
    return headers.has("x-cron-secret") &&
      headers.get("x-required-rollout-mode") === "disabled"
      ? Response.json({
          generated: true,
          delivery: { status: "sent", id: "email-id" },
          alertAuditRecorded: true,
        })
      : Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  throw new Error(`Unexpected request: ${url.pathname}`);
};

describe("target deployment smoke", () => {
  const originalRolloutMode = process.env.ROLLOUT_MODE;

  beforeEach(() => {
    process.env.ROLLOUT_MODE = "disabled";
  });

  afterAll(() => {
    if (originalRolloutMode === undefined) {
      delete process.env.ROLLOUT_MODE;
    } else {
      process.env.ROLLOUT_MODE = originalRolloutMode;
    }
  });

  it("validates target identity and transport", () => {
    expect(
      validateTargetBaseUrl(
        "https://krypto.example.com",
        "krypto.example.com",
      ).hostname,
    ).toBe("krypto.example.com");
    expect(() =>
      validateTargetBaseUrl(
        "http://krypto.example.com",
        "krypto.example.com",
      ),
    ).toThrow("requires HTTPS");
    expect(() =>
      validateTargetBaseUrl(
        "https://other.example.com",
        "krypto.example.com",
      ),
    ).toThrow("does not match");
  });

  it("extracts only the admin session cookie", () => {
    const headers = new Headers({
      "set-cookie":
        "krypto-admin-token=token-value; Path=/; HttpOnly; SameSite=Lax",
    });
    expect(extractSessionCookie(headers)).toBe(
      "krypto-admin-token=token-value",
    );
  });

  it("validates an exact lowercase 40-hex release SHA and rejects everything else", () => {
    expect(validateReleaseSha(TEST_RELEASE_SHA)).toBe(TEST_RELEASE_SHA);
    expect(() => validateReleaseSha(TEST_RELEASE_SHA.toUpperCase())).toThrow(
      "40 lowercase hexadecimal",
    );
    expect(() => validateReleaseSha(TEST_RELEASE_SHA.slice(0, 39))).toThrow(
      "40 lowercase hexadecimal",
    );
    expect(() => validateReleaseSha(`${TEST_RELEASE_SHA}0`)).toThrow(
      "40 lowercase hexadecimal",
    );
    expect(() => validateReleaseSha("not-a-sha")).toThrow(
      "40 lowercase hexadecimal",
    );
  });

  it("validates an exact sha256:<64-hex> image digest and rejects everything else", () => {
    expect(validateImageDigest(TEST_IMAGE_DIGEST)).toBe(TEST_IMAGE_DIGEST);
    expect(() =>
      validateImageDigest(TEST_IMAGE_DIGEST.toUpperCase()),
    ).toThrow("sha256:<64 lowercase hex>");
    expect(() =>
      validateImageDigest(TEST_IMAGE_DIGEST.replace("sha256:", "sha1:")),
    ).toThrow("sha256:<64 lowercase hex>");
    expect(() => validateImageDigest(TEST_IMAGE_DIGEST.slice(0, -1))).toThrow(
      "sha256:<64 lowercase hex>",
    );
  });

  it.each([
    { name: "exact provider and audit", responseId: "email-id", auditId: "email-id", count: 1, approved: true },
    { name: "minimum ID length", responseId: "x", auditId: "x", count: 1, approved: true },
    { name: "maximum ID length", responseId: "x".repeat(128), auditId: "x".repeat(128), count: 1, approved: true },
    { name: "missing response ID", responseId: undefined, auditId: "email-id", count: 1, approved: false },
    { name: "empty response ID", responseId: "", auditId: "email-id", count: 1, approved: false },
    { name: "non-string response ID", responseId: 123, auditId: "123", count: 1, approved: false },
    { name: "unsafe response ID", responseId: "email-id\n", auditId: "email-id", count: 1, approved: false },
    { name: "overlong response ID", responseId: "x".repeat(129), auditId: "email-id", count: 1, approved: false },
    { name: "unrelated audit", responseId: "email-id", auditId: "different-message", count: 1, approved: false },
    { name: "missing audit", responseId: "email-id", auditId: null, count: 0, approved: false },
    { name: "duplicate audits", responseId: "email-id", auditId: "email-id", count: 2, approved: false },
  ])("proves disabled HTTP, auth, provider, and database behavior: $name", async ({
    responseId, auditId, count, approved,
  }) => {
    const uuids = [
      "123e4567-e89b-42d3-a456-426614174000",
      "123e4567-e89b-42d3-a456-426614174001",
      "123e4567-e89b-42d3-a456-426614174002",
      "123e4567-e89b-42d3-a456-426614174003",
      "123e4567-e89b-42d3-a456-426614174004",
    ];
    const createApproval = jest.fn(async () => undefined);
    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "postgresql://operator:secret@db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl: async (input, init) => {
          const response = await successfulFetch(input, init);
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.pathname === "/api/agent/daily-summary" && response.status === 200) {
            return Response.json({
              generated: true,
              delivery: { status: "sent", id: responseId },
              alertAuditRecorded: true,
            });
          }
          return response;
        },
        randomUuid: () => uuids.shift()!,
        now: () => new Date("2026-07-14T22:00:00.000Z"),
        inspectBefore: async () => ({
          tradeCount: 4,
          activeKryptoCronJobs: 0,
          pendingKryptoHttpRequests: 0,
          state: {
            present: true,
            accountingStatus: "RECONCILED",
            openPosition: false,
            activeLease: false,
          },
        }),
        inspectAfter: async ({ idempotencyKeys, providerMessageId }) => {
          const beforeDelivery = idempotencyKeys.length === 1 &&
            idempotencyKeys[0]?.includes("mode-mismatch");
          expect(providerMessageId).toBe(beforeDelivery ? undefined : responseId);
          return beforeDelivery
            ? {
                runCount: 0,
                disabledRunCount: 0,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: null,
                providerMessageId: null,
                deliveryAuditCount: 0,
              }
            : {
                runCount: 2,
                disabledRunCount: 2,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: "sent",
                providerMessageId: auditId,
                deliveryAuditCount: count,
              };
        },
        createBinding: async () => undefined,
        createApproval,
        runProviders: async () => ({
          foundry: {
            latencyMs: 100,
            responseLength: 2,
            inputTokens: 5,
            outputTokens: 1,
            totalTokens: 6,
            structured: {
              latencyMs: 120,
              action: "HOLD",
              notionalUSD: null,
            },
          },
          coinbase: {
            latencyMs: 80,
            spotPriceFinite: true,
            completeCandleCount: 2,
          },
          postHog: {
            latencyMs: 20,
            flushed: true,
            smokeId: "posthog-smoke-id",
          },
        }),
      },
    );

    expect(report.passed).toBe(approved);
    expect(report.manualGatesRemaining.length === 0).toBe(approved);
    if (!approved) {
      expect(report.binding).toBeNull();
      expect(createApproval).not.toHaveBeenCalled();
      expect(report.checks.some((check) => check.id === "provider-connectivity")).toBe(false);
      return;
    }
    expect(report.checks.find((check) => check.id === "daily-summary-delivery")?.evidence)
      .toMatchObject({ providerMessageId: responseId, deliveryStatus: "sent" });
    expect(report.checks.find((check) => check.id === "database-postconditions")?.evidence)
      .toMatchObject({ providerMessageId: responseId, deliveryAuditCount: 1 });
    expect(report.checks).toHaveLength(15);
    expect(report.checks.every((check) => check.status === "pass")).toBe(
      true,
    );
    expect(createApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        targetOrigin: "https://krypto.example.com",
        cronSecret: "cron-secret",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      }),
    );
    expect(report.releaseSha).toBe(TEST_RELEASE_SHA);
    expect(report.imageDigest).toBe(TEST_IMAGE_DIGEST);
    expect(report.rolloutMode).toBe("disabled");
    const expectedCronSecretBinding = cronSecretBinding(
      "cron-secret",
      TEST_APPROVAL_SECRET,
    );
    expect(report.binding).toEqual({
      approvalId: report.evidenceIds.approval,
      bindingId: report.evidenceIds.databaseBinding,
      targetOrigin: "https://krypto.example.com",
      releaseSha: TEST_RELEASE_SHA,
      imageDigest: TEST_IMAGE_DIGEST,
      rolloutMode: "disabled",
      cronSecretBinding: expectedCronSecretBinding,
      approvalSignature: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    // The cron-secret binding cannot be reproduced from CRON_SECRET alone
    // (the retired MD5(cronSecret) fingerprint could be) -- it requires
    // DEPLOYMENT_APPROVAL_SECRET, which runtime/web never receives.
    expect(report.binding?.cronSecretBinding).not.toBe("cron-secret");
    expect(report.binding?.cronSecretBinding).toHaveLength(64);
  });

  it("rejects a missing or malformed release SHA and image digest before any target request", async () => {
    const fetchImpl = jest.fn();
    await expect(
      runTargetSmoke(
        {
          baseUrl: "https://krypto.example.com",
          expectedHost: "krypto.example.com",
          databaseUrl: "******db.example.com/postgres",
          cronSecret: "cron-secret",
          adminPassword: "admin-password",
          releaseSha: "",
          imageDigest: TEST_IMAGE_DIGEST,
          approvalSecret: TEST_APPROVAL_SECRET,
        },
        { fetchImpl },
      ),
    ).rejects.toThrow("RELEASE_SHA and IMAGE_DIGEST are required.");
    await expect(
      runTargetSmoke(
        {
          baseUrl: "https://krypto.example.com",
          expectedHost: "krypto.example.com",
          databaseUrl: "******db.example.com/postgres",
          cronSecret: "cron-secret",
          adminPassword: "admin-password",
          releaseSha: "NOT-LOWERCASE-HEX",
          imageDigest: TEST_IMAGE_DIGEST,
          approvalSecret: TEST_APPROVAL_SECRET,
        },
        { fetchImpl },
      ),
    ).rejects.toThrow("40 lowercase hexadecimal");
    await expect(
      runTargetSmoke(
        {
          baseUrl: "https://krypto.example.com",
          expectedHost: "krypto.example.com",
          databaseUrl: "******db.example.com/postgres",
          cronSecret: "cron-secret",
          adminPassword: "admin-password",
          releaseSha: TEST_RELEASE_SHA,
          imageDigest: "not-a-digest",
          approvalSecret: TEST_APPROVAL_SECRET,
        },
        { fetchImpl },
      ),
    ).rejects.toThrow("sha256:<64 lowercase hex>");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a missing or too-short DEPLOYMENT_APPROVAL_SECRET before any target request", async () => {
    const fetchImpl = jest.fn();
    await expect(
      runTargetSmoke(
        {
          baseUrl: "https://krypto.example.com",
          expectedHost: "krypto.example.com",
          databaseUrl: "******db.example.com/postgres",
          cronSecret: "cron-secret",
          adminPassword: "admin-password",
          releaseSha: TEST_RELEASE_SHA,
          imageDigest: TEST_IMAGE_DIGEST,
          approvalSecret: "",
        },
        { fetchImpl },
      ),
    ).rejects.toThrow("DEPLOYMENT_APPROVAL_SECRET is required.");
    await expect(
      runTargetSmoke(
        {
          baseUrl: "https://krypto.example.com",
          expectedHost: "krypto.example.com",
          databaseUrl: "******db.example.com/postgres",
          cronSecret: "cron-secret",
          adminPassword: "admin-password",
          releaseSha: TEST_RELEASE_SHA,
          imageDigest: TEST_IMAGE_DIGEST,
          approvalSecret: "too-short",
        },
        { fetchImpl },
      ),
    ).rejects.toThrow("at least 32 characters");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never persists or reports the raw cron secret or approval secret", async () => {
    const uuids = [
      "223e4567-e89b-42d3-a456-426614174000",
      "223e4567-e89b-42d3-a456-426614174001",
      "223e4567-e89b-42d3-a456-426614174002",
      "223e4567-e89b-42d3-a456-426614174003",
      "223e4567-e89b-42d3-a456-426614174004",
    ];
    const createApproval = jest.fn(async () => undefined);
    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "******db.example.com/postgres",
        cronSecret: "super-secret-cron-value",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl: successfulFetch,
        randomUuid: () => uuids.shift()!,
        now: () => new Date("2026-07-14T22:00:00.000Z"),
        inspectBefore: async () => ({
          tradeCount: 4,
          activeKryptoCronJobs: 0,
          pendingKryptoHttpRequests: 0,
          state: {
            present: true,
            accountingStatus: "RECONCILED",
            openPosition: false,
            activeLease: false,
          },
        }),
        inspectAfter: async ({ idempotencyKeys }) =>
          idempotencyKeys.length === 1 &&
          idempotencyKeys[0]?.includes("mode-mismatch")
            ? {
                runCount: 0,
                disabledRunCount: 0,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: null,
                providerMessageId: null,
                deliveryAuditCount: 0,
              }
            : {
                runCount: 2,
                disabledRunCount: 2,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: "sent",
                providerMessageId: "email-id",
                deliveryAuditCount: 1,
              },
        createBinding: async () => undefined,
        createApproval,
        runProviders: async () => ({
          foundry: {
            latencyMs: 100,
            responseLength: 2,
            inputTokens: 5,
            outputTokens: 1,
            totalTokens: 6,
            structured: {
              latencyMs: 120,
              action: "HOLD",
              notionalUSD: null,
            },
          },
          coinbase: {
            latencyMs: 80,
            spotPriceFinite: true,
            completeCandleCount: 2,
          },
          postHog: {
            latencyMs: 20,
            flushed: true,
            smokeId: "posthog-smoke-id",
          },
        }),
      },
    );

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("super-secret-cron-value");
    expect(serialized).not.toContain(TEST_APPROVAL_SECRET);
  });

  it("leaves binding null and skips approval persistence on a blocked run", async () => {
    const createApproval = jest.fn();
    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "******db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl: async () =>
          Response.json({ error: "Unauthorized" }, { status: 401 }),
        createApproval,
      },
    );

    expect(report.passed).toBe(false);
    expect(report.binding).toBeNull();
    expect(report.releaseSha).toBe(TEST_RELEASE_SHA);
    expect(report.imageDigest).toBe(TEST_IMAGE_DIGEST);
    expect(createApproval).not.toHaveBeenCalled();
  });

  it("does not invoke the agent when the target is not disabled", async () => {
    const inspectBefore = jest.fn();
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      return headers.has("x-cron-secret")
        ? Response.json({ rolloutMode: "paper" })
        : Response.json({ error: "Unauthorized" }, { status: 401 });
    };

    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "postgresql://operator:secret@db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl,
        inspectBefore,
      },
    );

    expect(report.passed).toBe(false);
    expect(report.checks).toEqual([
      expect.objectContaining({
        id: "target-rollout-mode",
        status: "block",
      }),
    ]);
    expect(inspectBefore).not.toHaveBeenCalled();
  });

  it("stops before agent invocation when runtime database binding fails", async () => {
    const paths: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input
            : input.url,
      );
      paths.push(url.pathname);
      const headers = new Headers(init?.headers);
      return headers.has("x-cron-secret")
        ? Response.json({
            rolloutMode: "disabled",
            databaseBinding: headers.has("x-database-challenge")
              ? false
              : null,
          })
        : Response.json({ error: "Unauthorized" }, { status: 401 });
    };

    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "******db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl,
        createBinding: async () => undefined,
        inspectBefore: async () => ({
          tradeCount: 0,
          activeKryptoCronJobs: 0,
          pendingKryptoHttpRequests: 0,
          state: {
            present: true,
            accountingStatus: "RECONCILED",
            openPosition: false,
            activeLease: false,
          },
        }),
      },
    );

    expect(report.passed).toBe(false);
    expect(paths).not.toContain("/api/agent/run");
    expect(
      report.checks.find((check) => check.id === "database-target-binding"),
    ).toEqual(expect.objectContaining({ status: "block" }));
  });

  it("stops before binding when a Krypto HTTP request is queued", async () => {
    const createBinding = jest.fn();
    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "******db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl: successfulFetch,
        createBinding,
        inspectBefore: async () => ({
          tradeCount: 0,
          activeKryptoCronJobs: 0,
          pendingKryptoHttpRequests: 1,
          state: {
            present: true,
            accountingStatus: "RECONCILED",
            openPosition: false,
            activeLease: false,
          },
        }),
      },
    );

    expect(report.passed).toBe(false);
    expect(createBinding).not.toHaveBeenCalled();
    expect(
      report.checks.find((check) => check.id === "database-safety"),
    ).toEqual(expect.objectContaining({ status: "block" }));
  });

  it("does not run providers when database postconditions fail", async () => {
    const runProviders = jest.fn();
    const report = await runTargetSmoke(
      {
        baseUrl: "https://krypto.example.com",
        expectedHost: "krypto.example.com",
        databaseUrl: "******db.example.com/postgres",
        cronSecret: "cron-secret",
        adminPassword: "admin-password",
        releaseSha: TEST_RELEASE_SHA,
        imageDigest: TEST_IMAGE_DIGEST,
        approvalSecret: TEST_APPROVAL_SECRET,
      },
      {
        fetchImpl: successfulFetch,
        createBinding: async () => undefined,
        inspectBefore: async () => ({
          tradeCount: 4,
          activeKryptoCronJobs: 0,
          pendingKryptoHttpRequests: 0,
          state: {
            present: true,
            accountingStatus: "RECONCILED",
            openPosition: false,
            activeLease: false,
          },
        }),
        inspectAfter: async ({ idempotencyKeys }) =>
          idempotencyKeys.length === 1 &&
          idempotencyKeys[0]?.includes("mode-mismatch")
            ? {
                runCount: 0,
                disabledRunCount: 0,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: null,
                providerMessageId: null,
                deliveryAuditCount: 0,
              }
            : {
                runCount: 1,
                disabledRunCount: 1,
                tradeCount: 4,
                leaseReleased: true,
                deliveryStatus: "sent",
                providerMessageId: "email-id",
                deliveryAuditCount: 1,
              },
        runProviders,
      },
    );

    expect(report.passed).toBe(false);
    expect(runProviders).not.toHaveBeenCalled();
    expect(
      report.checks.find((check) => check.id === "database-postconditions"),
    ).toEqual(expect.objectContaining({ status: "block" }));
  });
});
