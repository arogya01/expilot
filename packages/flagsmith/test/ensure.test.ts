import { describe, expect, it } from "vitest";
import { ContractError, type Approval, type ApprovalAction, type FlagsmithAdmin } from "@expilot/contracts";
import {
  SetupMismatchError,
  createFlagsmithAdmin,
  ensureExperimentSetup,
  ensureFeature,
  ensureMetrics,
  ensureMvOptions,
  ensureStarted,
  mvOptionRequestFor,
  valuesEqual,
} from "../src/index.js";
import { API_URL, ENV_KEY, HASH, ORG_KEY, TARGET, approval, fakeFlagsmith, makeAudit, makeClock, makeGuard, preregBody } from "./helpers.js";

function build(options: Parameters<typeof fakeFlagsmith>[0] = {}) {
  const fake = fakeFlagsmith(options);
  const guard = makeGuard();
  const admin: FlagsmithAdmin = createFlagsmithAdmin(
    { apiUrl: API_URL, orgApiKey: ORG_KEY, environmentKey: ENV_KEY, projectId: 7 },
    { experimentKey: TARGET, preregHash: () => HASH, guard, audit: makeAudit(), clock: makeClock(), fetch: fake.fetch },
  );
  const asked: ApprovalAction[] = [];
  const approvalFor = (action: ApprovalAction): Approval => {
    asked.push(action);
    return approval(action);
  };
  return { fake, admin, asked, approvalFor };
}

describe("ensureExperimentSetup (fresh)", () => {
  it("creates feature, MV options (allocation 0, keyed), metrics (primary first) and the experiment, in order, with one approval per call", async () => {
    const { fake, admin, asked, approvalFor } = build();
    const body = preregBody();
    const setup = await ensureExperimentSetup(admin, body, approvalFor);

    expect(asked).toEqual(["feature.create", "mv_option.create", "metric.create", "metric.create", "experiment.create"]);
    const posts = fake.posts.map((p) => p.path.replace(ENV_KEY, "ENV"));
    expect(posts).toEqual([
      "projects/7/features/",
      expect.stringMatching(/^projects\/7\/features\/\d+\/mv-options\/$/),
      "environments/ENV/experiment-metrics/",
      "environments/ENV/experiment-metrics/",
      "environments/ENV/experiments/",
    ]);
    expect(fake.posts[0]?.body).toEqual({ name: TARGET, initial_value: "Checkout", default_enabled: true, description: `ExPilot experiment ${TARGET}` });
    expect(fake.posts[1]?.body).toEqual({ feature: expect.any(Number), type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 });
    expect(fake.posts[2]?.body).toMatchObject({ name: "Checkout completed", aggregation: "occurrence", direction: "up", definition: { version: 1, event: "checkout_completed" } });
    expect(fake.posts[3]?.body).toMatchObject({ name: "Refund requested", direction: "down" });

    const optionId = setup.mvOptionIds["buy_now"]!;
    const expBody = fake.posts[4]?.body as { feature: number; metrics: { metric: number; expected_direction: string }[]; experiment_rollout: unknown };
    expect(expBody.feature).toBe(setup.feature.id);
    expect(expBody.metrics.map((m) => m.metric)).toEqual([setup.metrics[0]!.metric.id, setup.metrics[1]!.metric.id]);
    expect(expBody.metrics[0]?.expected_direction).toBe("increase");
    expect(expBody.experiment_rollout).toEqual({
      enabled: false,
      rollout_percentage: 100,
      feature_state_value: { type: "string", value: "Checkout" },
      multivariate_feature_state_values: [{ multivariate_feature_option: optionId, percentage_allocation: 50 }],
    });
    expect(setup.created).toEqual({ feature: true, mvOptionKeys: ["buy_now"], metricNames: ["Checkout completed", "Refund requested"], experiment: true });
    expect(setup.experiment.metrics[0]?.metric).toBe(setup.metrics[0]!.metric.id);
  });

  it("is idempotent: a second run reuses everything, makes no POST and asks for no approval", async () => {
    const { fake, admin, approvalFor } = build();
    const body = preregBody();
    const first = await ensureExperimentSetup(admin, body, approvalFor);
    const postsAfterFirst = fake.posts.length;
    const second = await ensureExperimentSetup(admin, body, () => {
      throw new Error("no approval should be requested");
    });
    expect(fake.posts).toHaveLength(postsAfterFirst);
    expect(second.created).toEqual({ feature: false, mvOptionKeys: [], metricNames: [], experiment: false });
    expect(second.experiment.id).toBe(first.experiment.id);
    expect(second.mvOptionIds).toEqual(first.mvOptionIds);
  });

  it("supports several variations with integer and boolean values", async () => {
    const { fake, admin, approvalFor } = build();
    const body = preregBody({
      control: { key: "control", value: { type: "integer", value: 1 } },
      variations: [
        { key: "two", value: { type: "integer", value: 2 }, weight: 30 },
        { key: "three", value: { type: "integer", value: 3 }, weight: 30 },
      ],
    });
    const setup = await ensureExperimentSetup(admin, body, approvalFor);
    expect(fake.posts[1]?.body).toMatchObject({ type: "int", integer_value: 2, key: "two" });
    expect(fake.posts[2]?.body).toMatchObject({ type: "int", integer_value: 3, key: "three" });
    expect(Object.keys(setup.mvOptionIds)).toEqual(["two", "three"]);
    const rollout = (fake.posts.at(-1)?.body as { experiment_rollout: { feature_state_value: unknown; multivariate_feature_state_values: unknown[] } }).experiment_rollout;
    expect(rollout.feature_state_value).toEqual({ type: "integer", value: "1" });
    expect(rollout.multivariate_feature_state_values).toHaveLength(2);
    expect(mvOptionRequestFor({ key: "on", value: { type: "boolean", value: true }, weight: 10 }, 5)).toMatchObject({ feature: 5, type: "bool", boolean_value: true });
  });
});

describe("ensure* mismatch handling (never silently 'fixes' existing objects)", () => {
  it("feature with a different control value", async () => {
    const { fake, admin, approvalFor } = build();
    fake.state.features.push({ id: 1, name: TARGET, initial_value: "Pay now" });
    const err = await ensureFeature(admin, preregBody(), approvalFor).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupMismatchError);
    expect(err).toBeInstanceOf(ContractError);
    expect((err as SetupMismatchError).mismatches[0]).toContain("initial_value");
    expect(fake.posts).toHaveLength(0);
  });

  it("feature whose list response omits initial_value cannot be verified and is accepted", async () => {
    const { fake, admin, approvalFor } = build();
    fake.state.features.push({ id: 1, name: TARGET });
    expect((await ensureFeature(admin, preregBody(), approvalFor)).created).toBe(false);
  });

  it("MV option with a different value, a different type, a non-zero allocation, an extra key and an unkeyed option", async () => {
    const body = preregBody();
    const cases: [Record<string, unknown>[], string][] = [
      [[{ id: 5, feature: 1, type: "unicode", string_value: "Purchase", key: "buy_now", default_percentage_allocation: 0 }], "value"],
      [[{ id: 5, feature: 1, type: "int", integer_value: 3, key: "buy_now", default_percentage_allocation: 0 }], "type int"],
      [[{ id: 5, feature: 1, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 100 }], "default_percentage_allocation"],
      [[{ id: 5, feature: 1, type: "unicode", string_value: "Hi", key: "rogue", default_percentage_allocation: 0 }], "not in the pre-registration"],
      [[{ id: 5, feature: 1, type: "unicode", string_value: "Buy now", key: null, default_percentage_allocation: 0 }], "no key"],
    ];
    for (const [options, needle] of cases) {
      const { fake, admin, approvalFor } = build();
      fake.state.mv.push(...options);
      const err = (await ensureMvOptions(admin, 1, body, approvalFor).catch((e: unknown) => e)) as SetupMismatchError;
      expect(err).toBeInstanceOf(SetupMismatchError);
      expect(err.message).toContain(needle);
      expect(fake.posts).toHaveLength(0);
    }
  });

  it("creates only the missing MV options when some already exist", async () => {
    const { fake, admin, asked, approvalFor } = build();
    const body = preregBody({
      variations: [
        { key: "buy_now", value: { type: "string", value: "Buy now" }, weight: 30 },
        { key: "pay_now", value: { type: "string", value: "Pay now" }, weight: 30 },
      ],
    });
    fake.state.mv.push({ id: 5, feature: 1, type: "unicode", string_value: "Buy now", key: "buy_now", default_percentage_allocation: 0 });
    const r = await ensureMvOptions(admin, 1, body, approvalFor);
    expect(r.createdKeys).toEqual(["pay_now"]);
    expect(r.idsByKey["buy_now"]).toBe(5);
    expect(asked).toEqual(["mv_option.create"]);
  });

  it("metric with another event: errors before creating any other metric", async () => {
    const { fake, admin, approvalFor } = build();
    fake.state.metrics.push({ id: 9, name: "Refund requested", aggregation: "occurrence", direction: "down", definition: { version: 1, event: "refund_issued" } });
    const err = (await ensureMetrics(admin, preregBody(), approvalFor).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err).toBeInstanceOf(SetupMismatchError);
    expect(err.message).toContain("refund_issued");
    expect(fake.posts).toHaveLength(0);
  });

  it("metric with another aggregation or direction", async () => {
    const { fake, admin, approvalFor } = build();
    fake.state.metrics.push({ id: 9, name: "Checkout completed", aggregation: "count", direction: "informational", definition: { version: 1, event: "checkout_completed" } });
    const err = (await ensureMetrics(admin, preregBody(), approvalFor).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err.mismatches).toHaveLength(2);
  });

  it("duplicate metric names in the prereg are refused", async () => {
    const { admin, approvalFor } = build();
    const body = preregBody({
      guardrails: [
        {
          metric: { name: "Checkout completed", aggregation: "occurrence", direction: "down", event: "refund_requested" },
          expectedDirection: "not_increase",
          tolerance: 0.05,
        },
      ],
    });
    await expect(ensureMetrics(admin, body, approvalFor)).rejects.toBeInstanceOf(SetupMismatchError);
  });

  async function withExisting() {
    const t = build();
    const body = preregBody();
    await ensureExperimentSetup(t.admin, body, t.approvalFor);
    return { ...t, body };
  }

  it("existing experiment whose rollout weight differs", async () => {
    const t = await withExisting();
    const exp = t.fake.state.experiments[0] as { rollout: { multivariate_feature_state_values: { percentage_allocation: number }[] } };
    exp.rollout.multivariate_feature_state_values[0]!.percentage_allocation = 20;
    const err = (await ensureExperimentSetup(t.admin, t.body, () => approval("experiment.create")).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err).toBeInstanceOf(SetupMismatchError);
    expect(err.message).toContain("allocation is 20");
  });

  it("existing experiment whose rollout percentage and control value differ", async () => {
    const t = await withExisting();
    const exp = t.fake.state.experiments[0] as { rollout: { rollout_percentage: number; feature_state_value: { value: string } } };
    exp.rollout.rollout_percentage = 10;
    exp.rollout.feature_state_value.value = "Other";
    const err = (await ensureExperimentSetup(t.admin, t.body, () => approval("experiment.create")).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err.mismatches.some((m) => m.includes("rollout_percentage"))).toBe(true);
    expect(err.mismatches.some((m) => m.includes("control value"))).toBe(true);
  });

  it("existing experiment owned by someone else (different name) on the same feature", async () => {
    const t = await withExisting();
    (t.fake.state.experiments[0] as { name: string }).name = "someone_elses_test";
    const err = (await ensureExperimentSetup(t.admin, t.body, () => approval("experiment.create")).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err.message).toContain("someone_elses_test");
  });

  it("existing experiment whose primary metric is not metrics[0]", async () => {
    const t = await withExisting();
    const exp = t.fake.state.experiments[0] as { metrics: unknown[] };
    exp.metrics.reverse();
    const err = (await ensureExperimentSetup(t.admin, t.body, () => approval("experiment.create")).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err.message).toContain("metrics[0]");
  });

  it("a freshly created experiment that reads back with the primary metric not first is reported (dashboard would graph the wrong metric)", async () => {
    const t = build({ reverseMetricOrder: true });
    const err = (await ensureExperimentSetup(t.admin, preregBody(), t.approvalFor).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err).toBeInstanceOf(SetupMismatchError);
    expect(err.message).toContain("read-back");
    expect(err.message).toContain("metrics[0]");
  });

  it("a different guardrail attached or a missing guardrail is a mismatch", async () => {
    const t = await withExisting();
    (t.fake.state.experiments[0] as { metrics: unknown[] }).metrics.pop();
    const err = (await ensureExperimentSetup(t.admin, t.body, () => approval("experiment.create")).catch((e: unknown) => e)) as SetupMismatchError;
    expect(err.mismatches.some((m) => m.includes("has 1 metrics"))).toBe(true);
    expect(err.mismatches.some((m) => m.includes("is not attached"))).toBe(true);
  });

  it("a completed experiment on the feature does not block creating a new one", async () => {
    const t = await withExisting();
    (t.fake.state.experiments[0] as { status: string }).status = "completed";
    const again = await ensureExperimentSetup(t.admin, t.body, t.approvalFor);
    expect(again.created.experiment).toBe(true);
    expect(t.fake.state.experiments).toHaveLength(2);
  });
});

describe("ensureStarted", () => {
  it("starts a created experiment with an experiment.start approval", async () => {
    const t = build();
    const setup = await ensureExperimentSetup(t.admin, preregBody(), t.approvalFor);
    const r = await ensureStarted(t.admin, setup.experiment, t.approvalFor);
    expect(r.started).toBe(true);
    expect(r.experiment?.status).toBe("running");
    expect(t.asked.at(-1)).toBe("experiment.start");
    expect(t.fake.posts.at(-1)?.path).toMatch(/\/start\/$/);
  });
  it("does nothing when already running and refuses a completed experiment", async () => {
    const t = build();
    const never = () => {
      throw new Error("no approval expected");
    };
    expect(await ensureStarted(t.admin, { id: 1, status: "running" }, never)).toEqual({ started: false, experiment: null });
    await expect(ensureStarted(t.admin, { id: 1, status: "completed" }, never)).rejects.toBeInstanceOf(ContractError);
  });
});

describe("valuesEqual", () => {
  it("compares by declared type", () => {
    expect(valuesEqual("string", "a", "a")).toBe(true);
    expect(valuesEqual("string", 1, "1")).toBe(true);
    expect(valuesEqual("integer", "2", 2)).toBe(true);
    expect(valuesEqual("integer", "x", 2)).toBe(false);
    expect(valuesEqual("boolean", "True", true)).toBe(true);
    expect(valuesEqual("boolean", "false", true)).toBe(false);
    expect(valuesEqual("boolean", "yes", true)).toBe(false);
    expect(valuesEqual("string", undefined, "a")).toBe(false);
    expect(valuesEqual("string", null, null)).toBe(true);
  });
  it("mvOptionRequestFor rejects values that do not fit the declared type", () => {
    expect(() => mvOptionRequestFor({ key: "x", value: { type: "integer", value: 1.5 }, weight: 10 }, 5)).toThrow(ContractError);
    expect(() => mvOptionRequestFor({ key: "x", value: { type: "boolean", value: "maybe" }, weight: 10 }, 5)).toThrow(ContractError);
  });
});
