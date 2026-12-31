import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development the browser talks only to Vite; Vite forwards /api to the
// backend, so the browser never needs CORS or model credentials.
export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api": process.env.BACKEND_ORIGIN ?? "http://localhost:8000",
    },
  },
});
