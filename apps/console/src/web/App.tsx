import { useEffect, useState } from "react";
import { api } from "./api.js";
import { useAsync, useHashRoute } from "./hooks.js";
import { ExperimentList } from "./pages/ExperimentList.js";
import { ExperimentPage } from "./pages/ExperimentPage.js";

type Theme = "auto" | "light" | "dark";

function readTheme(): Theme {
  try {
    const t = localStorage.getItem("expilot-theme");
    return t === "light" || t === "dark" ? t : "auto";
  } catch {
    return "auto";
  }
}

function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    try {
      if (theme === "auto") localStorage.removeItem("expilot-theme");
      else localStorage.setItem("expilot-theme", theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);
  const next: Theme = theme === "auto" ? "light" : theme === "light" ? "dark" : "auto";
  return (
    <button className="btn small ghost" type="button" onClick={() => setTheme(next)} aria-label={`Theme: ${theme}. Switch to ${next}`}>
      Theme: {theme}
    </button>
  );
}

export function App() {
  const route = useHashRoute();
  const health = useAsync(() => api.health(), []);
  const h = health.data;
  const modeLabel = h ? `${h.flagsmith === "mock" ? "Demo Flagsmith" : "Live Flagsmith"} · ${h.llm === "mock" ? "Mock AI" : "Claude"}` : null;

  return (
    <div className="shell">
      <header className="topbar">
        <a className="brand" href="#/">
          <span className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 32 32">
              <path d="M9 22 L16 8 L23 22 M12 18 H20" stroke="currentColor" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span>ExPilot</span>
          <span className="brand-sub">Experiment closer</span>
        </a>
        <span className="spacer" />
        <div className="topbar-meta">
          {modeLabel && <span>{modeLabel}</span>}
          <ThemeToggle />
        </div>
      </header>
      <main>{route[0] === "x" && route[1] ? <ExperimentPage experimentKey={route[1]} tab={route[2]} health={h} /> : <ExperimentList health={h} />}</main>
    </div>
  );
}
