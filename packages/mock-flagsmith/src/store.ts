import type { Clock } from "@expilot/contracts";
import type {
  ExperimentRow,
  FeatureRow,
  IdentityRow,
  MetricRow,
  StoredEvent,
  WarehouseRow,
} from "./types.js";

/** Id ranges are disjoint per kind so a test that mixes up an option id, metric id and attachment id fails loudly. */
const ID_BASE = {
  feature: 1000,
  option: 2000,
  metric: 3000,
  attachment: 4000,
  experiment: 5000,
  warehouse: 6000,
  event: 0,
} as const;
type IdKind = keyof typeof ID_BASE;

/** All mutable state of one mock instance. Tests may read it through `handle.state`. */
export class MockState {
  features: FeatureRow[] = [];
  metrics: MetricRow[] = [];
  experiments: ExperimentRow[] = [];
  warehouses: WarehouseRow[] = [];
  events: StoredEvent[] = [];
  identities = new Map<string, IdentityRow>();
  /** Test hook: the next results computation fails (sets last_error_at, keeps the last good payload). */
  failNextComputation = false;
  private counters: Record<IdKind, number> = { ...ID_BASE };

  constructor(private readonly clock: Clock) {}

  nextId(kind: IdKind): number {
    this.counters[kind] += 1;
    return this.counters[kind];
  }

  nowIso(): string {
    return this.clock.now().toISOString();
  }

  nowMs(): number {
    return this.clock.now().getTime();
  }

  feature(id: number): FeatureRow | undefined {
    return this.features.find((f) => f.id === id);
  }

  featureByName(name: string): FeatureRow | undefined {
    return this.features.find((f) => f.name === name);
  }

  experiment(id: number): ExperimentRow | undefined {
    return this.experiments.find((e) => e.id === id);
  }

  metric(id: number): MetricRow | undefined {
    return this.metrics.find((m) => m.id === id);
  }

  /** The experiment that currently owns the feature's rollout override (any non-completed one). */
  activeExperimentFor(featureId: number): ExperimentRow | undefined {
    return this.experiments.find((e) => e.featureId === featureId && e.status !== "completed");
  }

  /** Warehouse that accepts SDK events: `{source: "flagsmith_database"}` (contract 8.3). */
  hasEventsWarehouse(): boolean {
    return this.warehouses.some((w) => w.config["source"] === "flagsmith_database");
  }

  reset(): void {
    this.features = [];
    this.metrics = [];
    this.experiments = [];
    this.warehouses = [];
    this.events = [];
    this.identities = new Map();
    this.failNextComputation = false;
    this.counters = { ...ID_BASE };
  }

  seedWarehouse(): WarehouseRow {
    const row: WarehouseRow = {
      id: this.nextId("warehouse"),
      warehouseType: "postgres",
      status: "connected",
      statusDetail: null,
      name: null,
      config: { source: "flagsmith_database" },
      createdAt: this.nowIso(),
    };
    this.warehouses.push(row);
    return row;
  }
}
