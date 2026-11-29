import type { Approval, ApprovalAction, FlagsmithAdmin, WarehouseConnection } from "@expilot/contracts";
import { FlagsmithApiError } from "@expilot/contracts";

export type ApprovalFor = (action: ApprovalAction) => Approval;

export type WarehouseCheckStatus = "connected" | "not_connected" | "missing" | "forbidden";

export interface WarehouseCheck {
  ok: boolean;
  status: WarehouseCheckStatus;
  connection: WarehouseConnection | null;
  /** True when the connection is the self-hosted Flagsmith-database mode (`config.source == "flagsmith_database"`). */
  flagsmithDatabase: boolean;
  detail: string;
}

/**
 * Preflight: is there a usable warehouse connection? Read-only. A 403 means experimentation is disabled
 * (EXPERIMENTATION_ENABLED=false) or the key is not an environment admin: reported, not thrown.
 * Flagsmith does not enforce a connection on create/start, but without one results fall over to the SaaS ClickHouse DSN.
 */
export async function checkWarehouse(admin: FlagsmithAdmin): Promise<WarehouseCheck> {
  let connections: WarehouseConnection[];
  try {
    connections = await admin.listWarehouseConnections();
  } catch (err) {
    if (err instanceof FlagsmithApiError && err.status === 403) {
      return {
        ok: false,
        status: "forbidden",
        connection: null,
        flagsmithDatabase: false,
        detail: "403 from warehouse-connections: experimentation is disabled (EXPERIMENTATION_ENABLED) or the API key is not an environment admin",
      };
    }
    throw err;
  }
  const connected = connections.find((c) => c.status === "connected");
  const chosen = connected ?? connections[0] ?? null;
  if (!chosen) {
    return { ok: false, status: "missing", connection: null, flagsmithDatabase: false, detail: "no warehouse connection on this environment" };
  }
  const flagsmithDatabase = chosen.config?.["source"] === "flagsmith_database";
  if (chosen.status !== "connected") {
    return {
      ok: false,
      status: "not_connected",
      connection: chosen,
      flagsmithDatabase,
      detail: `warehouse connection ${chosen.id} is "${chosen.status}"${chosen.status_detail ? `: ${chosen.status_detail}` : ""}`,
    };
  }
  return { ok: true, status: "connected", connection: chosen, flagsmithDatabase, detail: `warehouse connection ${chosen.id} (${chosen.warehouse_type}) is connected` };
}

/** List-then-create the self-hosted Flagsmith-database connection (one per environment). */
export async function ensureWarehouseConnection(
  admin: FlagsmithAdmin,
  approvalFor: ApprovalFor,
): Promise<{ connection: WarehouseConnection; created: boolean }> {
  const check = await checkWarehouse(admin);
  if (check.status === "connected" && check.connection) return { connection: check.connection, created: false };
  if (check.status === "not_connected" || check.status === "forbidden") {
    // An existing-but-unhealthy connection cannot be fixed by creating another (409: one per environment).
    throw new FlagsmithApiError({ status: check.status === "forbidden" ? 403 : 409, method: "GET", path: "environments/{env}/warehouse-connections/", message: check.detail });
  }
  const connection = await admin.createWarehouseConnection(
    { warehouse_type: "postgres", config: { source: "flagsmith_database" } },
    approvalFor("warehouse.create"),
  );
  return { connection, created: true };
}
