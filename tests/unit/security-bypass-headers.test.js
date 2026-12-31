import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";

const require = createRequire(import.meta.url);
const { stripUntrustedBypassHeaders, UNTRUSTED_BYPASS_HEADERS } = require("../../custom-server.js");

let server;
let baseUrl;
let seenHeaders;

beforeAll(async () => {
  require("../../custom-server.js");
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function fetchHeaders(headers = {}) {
  await fetch(baseUrl, { headers });
  return seenHeaders;
}

describe("stripUntrustedBypassHeaders", () => {
  it("lists the middleware / CLI bypass headers", () => {
    expect(UNTRUSTED_BYPASS_HEADERS).toEqual(
      expect.arrayContaining([
        "x-prerender-revalidate",
        "x-prerender-revalidate-if-generated",
        "x-middleware-subrequest",
        "x-9r-cli-token",
      ]),
    );
  });

  it("drops bypass headers for non-loopback sockets", () => {
    const req = { headers: {} };
    for (const h of UNTRUSTED_BYPASS_HEADERS) req.headers[h] = "forged";
    stripUntrustedBypassHeaders(req, { isLoopbackProxy: false, viaProxy: false });
    for (const h of UNTRUSTED_BYPASS_HEADERS) {
      expect(req.headers[h]).toBeUndefined();
    }
  });

  it("drops bypass headers when the request came through a reverse proxy hop", () => {
    const req = { headers: { "x-9r-cli-token": "keep-me-on-loopback-only" } };
    stripUntrustedBypassHeaders(req, { isLoopbackProxy: true, viaProxy: true });
    expect(req.headers["x-9r-cli-token"]).toBeUndefined();
  });

  it("keeps x-9r-cli-token on a direct loopback connection", () => {
    const req = { headers: { "x-9r-cli-token": "local-cli" } };
    stripUntrustedBypassHeaders(req, { isLoopbackProxy: true, viaProxy: false });
    expect(req.headers["x-9r-cli-token"]).toBe("local-cli");
  });

  it("strips framework bypass headers even on direct loopback", () => {
    const req = {
      headers: {
        "x-9r-cli-token": "local-cli",
        "x-prerender-revalidate": "preview-id",
        "x-middleware-subrequest": "middleware",
      },
    };
    stripUntrustedBypassHeaders(req, { isLoopbackProxy: true, viaProxy: false });
    expect(req.headers["x-9r-cli-token"]).toBe("local-cli");
    expect(req.headers["x-prerender-revalidate"]).toBeUndefined();
    expect(req.headers["x-middleware-subrequest"]).toBeUndefined();
  });
});

describe("custom-server integration", () => {
  it("passes a loopback CLI token only when bypass stripping is installed", async () => {
    expect(typeof stripUntrustedBypassHeaders).toBe("function");
    const headers = await fetchHeaders({ "x-9r-cli-token": "local-cli" });
    expect(headers["x-9r-cli-token"]).toBe("local-cli");
  });

  it("strips prerender bypass headers on a direct loopback connection", async () => {
    const headers = await fetchHeaders({
      "x-prerender-revalidate": "preview-id",
      "x-middleware-subrequest": "middleware",
      "x-9r-cli-token": "local-cli",
    });
    expect(headers["x-prerender-revalidate"]).toBeUndefined();
    expect(headers["x-middleware-subrequest"]).toBeUndefined();
    expect(headers["x-9r-cli-token"]).toBe("local-cli");
  });

  it("strips prerender bypass headers on a proxied loopback hop", async () => {
    const headers = await fetchHeaders({
      "x-forwarded-for": "203.0.113.1",
      "x-prerender-revalidate": "preview-id",
      "x-middleware-subrequest": "middleware",
    });
    expect(headers["x-prerender-revalidate"]).toBeUndefined();
    expect(headers["x-middleware-subrequest"]).toBeUndefined();
  });
});