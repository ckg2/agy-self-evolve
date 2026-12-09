/**
 * agy-self-evolve 右侧辅助栏面板极薄宿主挂载壳（核心逻辑位于零依赖 panel_core.mjs）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SidecarApp } from "sidecar_sdk";
import { createPanelHandlers } from "./panel_core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..", "..");
const handlers = createPanelHandlers(PLUGIN_ROOT);

const app = new SidecarApp();

app.page("/", () => handlers.renderHtml());

app.api(
  "/api/status",
  async () => {
    try {
      return await handlers.getState();
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  },
  "GET"
);

app.api("/api/action", async (body) => handlers.handleAction(body), "POST");

app.run();
