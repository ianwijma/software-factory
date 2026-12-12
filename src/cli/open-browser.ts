import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** How long the redirect file lives after the browser was started. */
export const REDIRECT_LIFETIME_MS = 30_000;

export interface BrowserOpener {
  /** Starts the browser on a file:// URL. Returns false if that could not be started. */
  launch(fileUrl: string): boolean;
  lifetimeMs?: number;
}

export interface OpenedBrowser {
  /** Removes the redirect file and its directory. Safe to call more than once. */
  cleanup(): Promise<void>;
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** A page that sends the browser on to `url`. The URL is escaped for both uses. */
export function redirectHtml(url: string): string {
  // JSON.stringify makes a valid JS string; "<" is escaped so "</script>" cannot end the script.
  const script = JSON.stringify(url).replace(/</g, "\\u003c");
  return `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>software-factory</title>
<script>location.replace(${script});</script>
<p>Opening software-factory. <a href="${escapeHtml(url)}">Click here if nothing happens.</a></p>
`;
}

/**
 * Opens `url` without ever putting it on a command line (any local user can read
 * those with `ps`). The browser is pointed at a private file that redirects to it,
 * like Jupyter does. The file (mode 0600, in a 0700 directory) is removed after
 * `lifetimeMs`, or earlier by `cleanup()`.
 */
export async function openBrowser(
  url: string,
  opener: BrowserOpener = systemOpener,
): Promise<OpenedBrowser | undefined> {
  // mkdtemp already creates the directory with mode 0700.
  const dir = await mkdtemp(join(tmpdir(), "software-factory-"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = async () => {
    clearTimeout(timer);
    await rm(dir, { recursive: true, force: true });
  };

  try {
    await chmod(dir, 0o700);
    const file = join(dir, "open.html");
    await writeFile(file, redirectHtml(url), { mode: 0o600 });
    if (!opener.launch(pathToFileURL(file).href)) {
      await cleanup();
      return undefined;
    }
  } catch {
    await cleanup().catch(() => {});
    return undefined;
  }

  timer = setTimeout(() => void cleanup().catch(() => {}), opener.lifetimeMs ?? REDIRECT_LIFETIME_MS);
  timer.unref?.();
  return { cleanup };
}

const systemOpener: BrowserOpener = {
  launch(fileUrl) {
    const command =
      process.platform === "darwin"
        ? ["open", fileUrl]
        : process.platform === "win32"
          ? ["rundll32", "url.dll,FileProtocolHandler", fileUrl]
          : ["xdg-open", fileUrl];
    try {
      Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
      return true;
    } catch {
      return false;
    }
  },
};
