import { createRoot } from "react-dom/client";
import { FlagsmithProvider } from "@flagsmith/flagsmith/react";
import { App } from "./App";
import flagsmith from "./flagsmith";

createRoot(document.getElementById("root")!).render(
  <FlagsmithProvider
    flagsmith={flagsmith}
    options={{
      environmentID: "replace-me",
      api: "http://localhost:8000/api/v1/",
      enableEvents: true,
      eventProcessorConfig: { eventsApiUrl: "http://localhost:8000/api/" },
      // A client SDK only records an exposure ($flag_exposure) and a joinable conversion for an IDENTIFIED user: without an
      // identity useExperiment() records nothing and trackEvent() has no identifier. Use your real, stable user id here.
      identity: "demo-user-1",
      traits: { plan: "free" },
    }}
  >
    <App />
  </FlagsmithProvider>,
);
