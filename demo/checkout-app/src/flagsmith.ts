import flagsmith from "@flagsmith/flagsmith";

// Self-hosted Flagsmith (Postgres + task processor). Note the two different URLs:
//  - `api` is the Flags API (ends in /api/v1/)
//  - `eventsApiUrl` is where the SDK posts experiment events. The SDK appends "v1/events",
//    so it must end in /api/ (NOT /api/v1/, which would post to /api/v1/v1/events and 404).
export const FLAGSMITH_API = "http://localhost:8000/api/v1/";
export const FLAGSMITH_EVENTS_API = "http://localhost:8000/api/";

/**
 * Non-React bootstrap. `identity` is REQUIRED for experiments: exposures and conversions are joined per identity, and the JS
 * SDK skips both (with a log) when nobody is identified. main.tsx does the same through FlagsmithProvider options.
 */
export async function initFlagsmith(environmentID: string, identity: string): Promise<void> {
  await flagsmith.init({
    environmentID,
    api: FLAGSMITH_API,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: FLAGSMITH_EVENTS_API },
    identity,
  });
}

export default flagsmith;
