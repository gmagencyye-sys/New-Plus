import React from "react";
import ReactDOM from "react-dom/client";
import { HarnessApp } from "./HarnessApp";
import "../../../web-app/src/index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HarnessApp />
  </React.StrictMode>
);
