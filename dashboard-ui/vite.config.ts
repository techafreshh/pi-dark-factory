import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  base: "/dashboard/",
  build: { outDir: "dist" },
  // local UI work talks to the live read-only sidecar; the path is kept as-is
  // because bin/dashboard.ts serves both /api and /dashboard/api.
  server: {
    proxy: {
      "/dashboard/api": { target: process.env.DASHBOARD_PROXY ?? "http://10.0.1.1:8787", changeOrigin: true },
      "/api": { target: process.env.DASHBOARD_PROXY ?? "http://10.0.1.1:8787", changeOrigin: true },
      "/health": { target: process.env.DASHBOARD_PROXY ?? "http://10.0.1.1:8787", changeOrigin: true },
    },
  },
});
