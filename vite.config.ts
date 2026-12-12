import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Set by `software-factory --dev`: the port of the CLI server that /ws goes to.
const cliPort = process.env.SOFTWARE_FACTORY_CLI_PORT;

export default defineConfig({
  root: "src/web",
  // Repo-root `public/`: `favicon.svg` there is also the project icon T3 Code picks up.
  publicDir: "../../public",
  plugins: [react()],
  server: cliPort
    ? {
        proxy: { "/ws": { target: `ws://127.0.0.1:${cliPort}`, ws: true } },
        // Set with `--tailnet`: the machine's Tailscale name, which `tailscale serve` forwards as Host.
        allowedHosts: process.env.SOFTWARE_FACTORY_TAILNET_HOST ? [process.env.SOFTWARE_FACTORY_TAILNET_HOST] : [],
      }
    : {},
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true,
  },
});
