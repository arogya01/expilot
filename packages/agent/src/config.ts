import { resolve } from "node:path";
import { ENV_VARS, ExpilotConfigSchema, ExpilotError, type ExpilotConfig } from "@expilot/contracts";

const nonEmpty = (v: string | undefined): string | null => (v !== undefined && v.trim() !== "" ? v.trim() : null);

/**
 * Environment -> ExpilotConfig. Offline-safe defaults: Flagsmith defaults to the bundled mock and the LLM to the
 * mock unless an Anthropic key is present, so nothing can touch a real Flagsmith or spend tokens by accident.
 * Secrets are read here and never written anywhere. Model: EXPILOT_ANTHROPIC_MODEL, falling back to EXPILOT_MODEL.
 */
export function loadConfig(env: Record<string, string | undefined>): ExpilotConfig {
  const flagsmith = nonEmpty(env[ENV_VARS.mode]) ?? "mock";
  if (flagsmith !== "mock" && flagsmith !== "live") throw new ExpilotError(`${ENV_VARS.mode} must be "mock" or "live", got ${JSON.stringify(flagsmith)}`);
  const anthropicApiKey = nonEmpty(env[ENV_VARS.anthropicKey]);
  const llm = nonEmpty(env[ENV_VARS.llm]) ?? (anthropicApiKey ? "anthropic" : "mock");
  if (llm !== "mock" && llm !== "anthropic") throw new ExpilotError(`${ENV_VARS.llm} must be "mock" or "anthropic", got ${JSON.stringify(llm)}`);
  const projectRaw = nonEmpty(env[ENV_VARS.projectId]);
  if (projectRaw !== null && !/^\d+$/.test(projectRaw)) throw new ExpilotError(`${ENV_VARS.projectId} must be an integer`);
  return ExpilotConfigSchema.parse({
    flagsmith,
    llm,
    apiUrl: nonEmpty(env[ENV_VARS.apiUrl]),
    eventsApiUrl: nonEmpty(env[ENV_VARS.eventsUrl]),
    orgApiKey: nonEmpty(env[ENV_VARS.orgApiKey]),
    environmentKey: nonEmpty(env[ENV_VARS.environmentKey]),
    serverKey: nonEmpty(env[ENV_VARS.serverKey]),
    projectId: projectRaw === null ? null : Number.parseInt(projectRaw, 10),
    anthropicApiKey,
    anthropicModel: nonEmpty(env[ENV_VARS.anthropicModel]) ?? nonEmpty(env.EXPILOT_MODEL),
    experimentsDir: resolve(nonEmpty(env[ENV_VARS.experimentsDir]) ?? "experiments"),
  });
}
