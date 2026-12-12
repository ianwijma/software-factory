/**
 * `--tailnet`: makes the app reachable from the user's other Tailscale machines with
 * `tailscale serve`. The app itself still listens on 127.0.0.1 only; Tailscale ends
 * TLS on this machine and forwards to it. Only devices in the tailnet can reach the
 * address, and they still need the token.
 */
export async function startTailnetServe(port: number): Promise<{ origin: string; stop(): Promise<void> }> {
  const status = await run(["tailscale", "status", "--json"]);
  if (status.code !== 0) throw new Error(`--tailnet needs Tailscale running on this machine (${status.text.trim() || "tailscale not found"}).`);
  const name = String((JSON.parse(status.text) as { Self?: { DNSName?: string } }).Self?.DNSName ?? "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]+\.ts\.net$/i.test(name)) throw new Error("--tailnet: this machine has no tailnet name (is MagicDNS on?).");

  // Same port on the tailnet side, so every checkout keeps its own address.
  const serve = await run(["tailscale", "serve", "--bg", `--https=${port}`, `http://127.0.0.1:${port}`]);
  if (serve.code !== 0) throw new Error(`--tailnet: tailscale serve failed:\n${serve.text.trim()}`);

  return {
    origin: `https://${name}:${port}`,
    async stop() {
      await run(["tailscale", "serve", `--https=${port}`, "off"]);
    },
  };
}

async function run(command: string[]): Promise<{ code: number; text: string }> {
  try {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    // `tailscale serve` waits forever when HTTPS is not enabled for the tailnet yet; its output says how to enable it.
    const timer = setTimeout(() => child.kill(), 20_000);
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    return { code, text: out + err };
  } catch (error) {
    return { code: 1, text: error instanceof Error ? error.message : String(error) };
  }
}
