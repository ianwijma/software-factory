import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openBrowser, redirectHtml } from "./open-browser.ts";

const url = "http://127.0.0.1:1234/#token=abc&x=\"'<script>";

test("the opener only sees a private file:// URL, never the token", async () => {
  let launched = "";
  const opened = await openBrowser(url, { launch: (fileUrl) => ((launched = fileUrl), true) });
  expect(opened).toBeDefined();
  expect(launched.startsWith("file://")).toBe(true);
  expect(launched).not.toContain("token");

  const file = fileURLToPath(launched);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  expect(readFileSync(file, "utf8")).toContain("location.replace(");

  await opened!.cleanup();
  expect(existsSync(dirname(file))).toBe(false);
  await opened!.cleanup(); // twice is fine
});

test("the file is not under a hidden directory (snap browsers cannot read those)", async () => {
  let launched = "";
  const opened = await openBrowser(url, { launch: (fileUrl) => ((launched = fileUrl), true) });
  expect(fileURLToPath(launched).split("/").some((part) => part.startsWith("."))).toBe(false);
  await opened!.cleanup();
});

test("the file is removed after the lifetime", async () => {
  let launched = "";
  await openBrowser(url, { launch: (fileUrl) => ((launched = fileUrl), true), lifetimeMs: 30 });
  const dir = dirname(fileURLToPath(launched));
  expect(existsSync(dir)).toBe(true);
  await Bun.sleep(150);
  expect(existsSync(dir)).toBe(false);
});

test("a failed launch leaves nothing behind", async () => {
  let launched = "";
  const opened = await openBrowser(url, { launch: (fileUrl) => ((launched = fileUrl), false) });
  expect(opened).toBeUndefined();
  expect(existsSync(dirname(fileURLToPath(launched)))).toBe(false);
});

test("the URL is escaped in the script and in the link", () => {
  const html = redirectHtml(url);
  expect(html).toContain(`location.replace(${JSON.stringify(url).replace(/</g, "\\u003c")});`);
  expect(html).not.toContain("<script>\"");
  expect(html.match(/<script>/g)).toHaveLength(1);
  expect(html).toContain('href="http://127.0.0.1:1234/#token=abc&#38;x=&#34;&#39;&#60;script&#62;"');
});
