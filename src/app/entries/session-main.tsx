import React from "react";
import ReactDOM from "react-dom/client";

import ChatWindowAppRouter from "../../chat/ChatWindowAppRouter.js";
import { WindowErrorBoundary } from "../../ui/error-boundary.js";
import "../../styles.css";
import "../../chat/auxiliary-launch-dialog.css";

window.addEventListener("error", (event) => {
  console.error("[session-main] window error", event.error ?? event.message);
});

window.addEventListener("unhandledrejection", (event) => {
  console.error("[session-main] unhandled rejection", event.reason);
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <WindowErrorBoundary pageClassName="session-page" windowLabel="Session">
      <ChatWindowAppRouter />
    </WindowErrorBoundary>
  </React.StrictMode>,
);
