import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import "@xyflow/react/dist/style.css";
import "./style.css";
import "@/lib/i18n";
import { bridgeResourceChangesToQueries, createAppQueryClient } from "@/api/queries";
import { App } from "./App";

const appQueryClient = createAppQueryClient();
bridgeResourceChangesToQueries(appQueryClient);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={appQueryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);
