import { afterEach, expect, spyOn, test } from "bun:test";
import { CLOSE_AUTH_TIMEOUT, CLOSE_BAD_MESSAGE, CLOSE_UNAUTHORIZED, type ServerMessage } from "../shared/protocol.ts";
import { handlers } from "./handlers.ts";
import { type AppServer, startServer } from "./server.ts";

const info = { version: "test", pid: 1, cwd: "/tmp" };
let server: AppServer;

afterEach(() => server?.stop());

function connect(origin = server.origin) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { Origin: origin } } as never);
  const messages: ServerMessage[] = [];
  const waiters: Array<(message: ServerMessage) => void> = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  };
  return {
    ws,
    opened: new Promise<void>((resolve) => (ws.onopen = () => resolve())),
    closed: new Promise<number>((resolve) => (ws.onclose = (event) => resolve(event.code))),
    send: (message: unknown) => ws.send(JSON.stringify(message)),
    next: () =>
      new Promise<ServerMessage>((resolve) => {
        const message = messages.shift();
        if (message) resolve(message);
        else waiters.push(resolve);
      }),
  };
}

test("the right token gets in and can call methods", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;

  client.send({ type: "auth", token: server.token });
  expect(await client.next()).toEqual({ type: "ready", info });
  expect(await client.next()).toEqual({ type: "event", name: "clients", data: { count: 1 } });

  client.send({ type: "request", id: 7, method: "ping", params: { sentAt: 123 } });
  expect(await client.next()).toMatchObject({ type: "response", id: 7, ok: true, result: { sentAt: 123 } });

  client.send({ type: "request", id: 8, method: "constructor", params: {} });
  expect(await client.next()).toMatchObject({ type: "response", id: 8, ok: false });
  client.ws.close();
});

test("a wrong token is closed", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.send({ type: "auth", token: "wrong" });
  expect(await client.closed).toBe(CLOSE_UNAUTHORIZED);
});

test("a request before the token is closed", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.send({ type: "request", id: 1, method: "ping", params: { sentAt: 1 } });
  expect(await client.closed).toBe(CLOSE_UNAUTHORIZED);
});

test("a silent socket is closed after the timeout, without the unauthorized code", async () => {
  server = startServer({ info, authTimeoutMs: 50 });
  const client = connect();
  expect(await client.closed).toBe(CLOSE_AUTH_TIMEOUT);
});

test("bad JSON closes with the bad message code, not unauthorized", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.ws.send("not json");
  expect(await client.closed).toBe(CLOSE_BAD_MESSAGE);
});

test("a big first message is closed", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.send({ type: "auth", token: "x".repeat(2000) });
  expect(await client.closed).toBe(CLOSE_BAD_MESSAGE);
});

test("an authenticated socket may send messages over 1 KiB", async () => {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.send({ type: "auth", token: server.token });
  await client.next();
  await client.next();
  // Strict params reject the padding key: an error response, not a closed socket.
  client.send({ type: "request", id: 1, method: "ping", params: { sentAt: 1, pad: "x".repeat(5000) } });
  expect(await client.next()).toEqual({ type: "response", id: 1, ok: false, error: "Invalid params" });
  client.ws.close();
});

async function authed() {
  server = startServer({ info });
  const client = connect();
  await client.opened;
  client.send({ type: "auth", token: server.token });
  await client.next();
  await client.next();
  return client;
}

test("params of the wrong type are rejected and the handler is not called", async () => {
  const ping = spyOn(handlers, "ping");
  const client = await authed();
  client.send({ type: "request", id: 1, method: "ping", params: { sentAt: "secret-value" } });
  const response = await client.next();
  expect(response).toEqual({ type: "response", id: 1, ok: false, error: "Invalid params" });
  expect(JSON.stringify(response)).not.toContain("secret-value");
  expect(ping).not.toHaveBeenCalled();
  client.ws.close();
  ping.mockRestore();
});

test("an unknown param key is rejected and the handler is not called", async () => {
  const ping = spyOn(handlers, "ping");
  const client = await authed();
  client.send({ type: "request", id: 2, method: "ping", params: { sentAt: 1, extra: true } });
  expect(await client.next()).toEqual({ type: "response", id: 2, ok: false, error: "Invalid params" });
  expect(ping).not.toHaveBeenCalled();
  client.ws.close();
  ping.mockRestore();
});

test("missing params are rejected", async () => {
  const client = await authed();
  client.send({ type: "request", id: 3, method: "ping" });
  expect(await client.next()).toEqual({ type: "response", id: 3, ok: false, error: "Invalid params" });
  client.ws.close();
});

test("valid params still work", async () => {
  const client = await authed();
  client.send({ type: "request", id: 4, method: "ping", params: { sentAt: 7 } });
  expect(await client.next()).toMatchObject({ type: "response", id: 4, ok: true, result: { sentAt: 7 } });
  client.ws.close();
});

test("a malformed message after auth does not close the socket", async () => {
  const client = await authed();
  client.send({ type: "request", id: 5, method: 42 });
  expect(await client.next()).toMatchObject({ type: "response", id: 5, ok: false });
  client.send({ nonsense: true });
  client.send({ type: "request", id: 6, method: "ping", params: { sentAt: 1 } });
  expect(await client.next()).toMatchObject({ type: "response", id: 6, ok: true });
  client.ws.close();
});

test("too many unauthenticated sockets are refused with 503", async () => {
  server = startServer({ info, maxUnauthedSockets: 2 });
  const first = connect();
  const second = connect();
  await Promise.all([first.opened, second.opened]);
  const upgrade = () =>
    fetch(`${server.origin}/ws`, {
      headers: { Origin: server.origin, Upgrade: "websocket", Connection: "Upgrade" },
    });
  expect((await upgrade()).status).toBe(503);

  // Authenticating frees a slot.
  first.send({ type: "auth", token: server.token });
  await first.next();
  expect((await upgrade()).status).not.toBe(503);
  first.ws.close();
  second.ws.close();
});

test("a null byte in the path is a 400", async () => {
  server = startServer({ info });
  const response = await fetch(`${server.origin}/%00`);
  expect(response.status).toBe(400);
});

test("a malformed Host header is a plain 403", async () => {
  server = startServer({ info });
  const response = await fetch(`${server.origin}/`, { headers: { Host: `127.0.0.1:${server.port}.` } });
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("Forbidden");
});

test("a crash in the fetch handler gives a bare 500", async () => {
  server = startServer({ info, webDir: "/nonexistent\0dir" });
  const response = await fetch(`${server.origin}/`);
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal Server Error");
});

test("another website's origin cannot open a socket", async () => {
  server = startServer({ info });
  const response = await fetch(`${server.origin}/ws`, {
    headers: { Origin: "http://evil.example", Upgrade: "websocket", Connection: "Upgrade" },
  });
  expect(response.status).toBe(403);
});

test("an extra origin can be allowed (the Vite dev server)", async () => {
  server = startServer({ info });
  server.allowOrigin("http://127.0.0.1:5173");
  const client = connect("http://127.0.0.1:5173");
  await client.opened;
  client.send({ type: "auth", token: server.token });
  expect((await client.next()).type).toBe("ready");
  client.ws.close();
});

test("an unexpected Host header is refused (DNS rebinding)", async () => {
  server = startServer({ info });
  const response = await fetch(`${server.origin}/`, { headers: { Host: "evil.example" } });
  expect(response.status).toBe(403);
});
