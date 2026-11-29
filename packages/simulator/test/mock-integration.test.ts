import { describe, expect, it } from "vitest";
import { runSimulation, defaultPersonas } from "../src/index.js";

/**
 * Smoke test against @expilot/mock-flagsmith. The mock is built in parallel; until it exports
 * startMockFlagsmith this suite is skipped (not failed). Once ready, it checks the real SDK can
 * talk to it end to end and that the simulator's client-side counts are internally consistent.
 * Full exposure/results parity needs an experiment created through the mock admin API, which the
 * agent package's end-to-end test covers.
 */
interface MockHandle {
  apiUrl: string;
  eventsApiUrl: string;
  environmentKey: string;
  close(): Promise<void>;
}
type StartMock = (opts?: { port?: number }) => Promise<MockHandle>;

const mod = (await import("@expilot/mock-flagsmith")) as { startMockFlagsmith?: StartMock };
const ready = typeof mod.startMockFlagsmith === "function";

describe.skipIf(!ready)("simulator vs @expilot/mock-flagsmith", () => {
  it("runs the real SDK against the mock and returns consistent counts", async () => {
    const mock = await (mod.startMockFlagsmith as StartMock)({ port: 0 });
    try {
      const r = await runSimulation(
        {
          experimentKey: "checkout_cta_copy",
          users: 50,
          seed: 3,
          baselineRates: { purchase: 0.2 },
          effects: [],
          personas: defaultPersonas(),
        },
        { apiUrl: mock.apiUrl, eventsApiUrl: mock.eventsApiUrl, environmentKey: mock.environmentKey },
      );
      const exposed = Object.values(r.exposedByVariant).reduce((a, b) => a + b, 0);
      expect(exposed + r.notExposed).toBe(50);
      expect(r.simulated).toBe(true);
      expect(r.flushed).toBe(true);
    } finally {
      await mock.close();
    }
  }, 30_000);
});
