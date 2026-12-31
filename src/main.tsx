import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

const host = document.getElementById("root");

if (host) {
  createRoot(host).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

// Last-resort visibility: a rendering bug must not look like a dead app.
window.addEventListener("error", (e) => {
  console.error("[qlab] uncaught", e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  console.error("[qlab] unhandled rejection", e.reason);
});
