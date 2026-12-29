import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const backend = process.env.VITE_BACKEND ?? "http://localhost:4000";
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, host: true, proxy: { "/api": backend, "/ws": { target: backend.replace(/^http/, "ws"), ws: true } } },
  preview: { port: 4173, host: true, proxy: { "/api": backend, "/ws": { target: backend.replace(/^http/, "ws"), ws: true } } },
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: { output: { manualChunks: (id) => (id.includes("node_modules/echarts") || id.includes("node_modules/zrender") ? "echarts" : undefined) } },
  },
});
