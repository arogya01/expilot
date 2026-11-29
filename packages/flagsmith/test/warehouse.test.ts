import { describe, expect, it } from "vitest";
import { FlagsmithApiError } from "@expilot/contracts";
import { checkWarehouse, createFlagsmithAdmin, ensureWarehouseConnection } from "../src/index.js";
import { API_URL, ENV_KEY, HASH, ORG_KEY, TARGET, approval, fakeFlagsmith, jsonResponse, makeAudit, makeClock, makeGuard, stubFetch, type StubHandler } from "./helpers.js";

function adminFor(handler: StubHandler) {
  const stub = stubFetch(handler);
  const admin = createFlagsmithAdmin(
    { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
    { experimentKey: TARGET, preregHash: () => HASH, guard: makeGuard(), audit: makeAudit(), clock: makeClock(), fetch: stub.fetch },
  );
  return { admin, ...stub };
}

describe("checkWarehouse", () => {
  it("missing", async () => {
    const { admin } = adminFor(() => jsonResponse(200, []));
    const r = await checkWarehouse(admin);
    expect(r).toMatchObject({ ok: false, status: "missing", connection: null });
  });
  it("connected self-hosted Flagsmith database", async () => {
    const { admin } = adminFor(() => jsonResponse(200, [{ id: 1, warehouse_type: "postgres", status: "connected", config: { source: "flagsmith_database" } }]));
    const r = await checkWarehouse(admin);
    expect(r).toMatchObject({ ok: true, status: "connected", flagsmithDatabase: true });
  });
  it("connected but another source", async () => {
    const { admin } = adminFor(() => jsonResponse(200, [{ id: 1, warehouse_type: "snowflake", status: "connected", config: null }]));
    expect(await checkWarehouse(admin)).toMatchObject({ ok: true, flagsmithDatabase: false });
  });
  it("errored connection is not ok and carries the detail", async () => {
    const { admin } = adminFor(() => jsonResponse(200, [{ id: 1, warehouse_type: "postgres", status: "errored", status_detail: "boom" }]));
    const r = await checkWarehouse(admin);
    expect(r.ok).toBe(false);
    expect(r.status).toBe("not_connected");
    expect(r.detail).toContain("boom");
  });
  it("prefers a connected connection over an errored one", async () => {
    const { admin } = adminFor(() =>
      jsonResponse(200, [
        { id: 1, warehouse_type: "postgres", status: "errored" },
        { id: 2, warehouse_type: "postgres", status: "connected" },
      ]),
    );
    expect((await checkWarehouse(admin)).connection?.id).toBe(2);
  });
  it("403 (experimentation disabled) is reported, other errors throw", async () => {
    const { admin } = adminFor(() => jsonResponse(403, { detail: "no" }));
    expect(await checkWarehouse(admin)).toMatchObject({ ok: false, status: "forbidden" });
    const { admin: broken } = adminFor(() => jsonResponse(500, {}));
    await expect(checkWarehouse(broken)).rejects.toBeInstanceOf(FlagsmithApiError);
  });
});

describe("ensureWarehouseConnection", () => {
  it("creates the flagsmith_database connection once, then reuses it", async () => {
    const fake = fakeFlagsmith();
    const { admin } = (() => {
      const a = createFlagsmithAdmin(
        { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
        { experimentKey: TARGET, preregHash: () => HASH, guard: makeGuard(), audit: makeAudit(), clock: makeClock(), fetch: fake.fetch },
      );
      return { admin: a };
    })();
    const first = await ensureWarehouseConnection(admin, (action) => approval(action));
    expect(first.created).toBe(true);
    expect(fake.posts[0]?.body).toEqual({ warehouse_type: "postgres", config: { source: "flagsmith_database" } });
    const second = await ensureWarehouseConnection(admin, () => {
      throw new Error("must not ask for approval when nothing is created");
    });
    expect(second.created).toBe(false);
    expect(fake.posts).toHaveLength(1);
  });

  it("refuses to pile a second connection on an errored one", async () => {
    const { admin, calls } = adminFor(() => jsonResponse(200, [{ id: 1, warehouse_type: "postgres", status: "errored" }]));
    await expect(ensureWarehouseConnection(admin, (a) => approval(a))).rejects.toBeInstanceOf(FlagsmithApiError);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});
