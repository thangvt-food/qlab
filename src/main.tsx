import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { reportError } from "./api";
import { installDebugBridge } from "./debug";
import App from "./App";
import "./styles.css";

const host = document.getElementById("root");

if (host) {
  createRoot(host).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  void installDebugBridge();
}

// Last-resort visibility: a rendering bug must not look like a dead app.
window.addEventListener("error", (e) => {
  reportError(`[qlab] uncaught ${e.message}`);
});
window.addEventListener("unhandledrejection", (e) => {
  reportError(`[qlab] unhandled rejection ${String(e.reason)}`);
});
