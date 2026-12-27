"use strict";

/*
 * The request timeout covers the answer's body as well: a server that sends the
 * headers and then stalls must not block the token refresh or the login.
 * Runs against a real local server, because only a real fetch() ties the body
 * to the abort signal.
 */
const assert = require("node:assert/strict");
const http = require("node:http");

const silent = { debug() {}, info() {}, warn() {}, error() {}, log() {} };
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;

const within = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      originalSetTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms);
    }),
  ]);

(async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write("{");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${server.address().port}/`;
  globalThis.fetch = (url, options) =>
    originalFetch(String(url).replace("https://api.home-connect.com/", local), options);

  const HomeConnect = require("../lib/homeconnect-api");
  const AuthService = require("../lib/auth-service");

  // API client: the same error as for a server that never answers.
  const hc = new HomeConnect("client", "", "refresh", { logger: silent, requestTimeoutMs: 100 });
  await assert.rejects(
    within(hc.init(), 2000),
    (error) => error.code === "ETIMEDOUT" && error.statusCode === 408 && /after 100ms/.test(error.message),
  );
  hc.destroy();

  // Device flow: its limit is fixed at 15 s, shortened here.
  globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 15000 ? 100 : ms, ...args);
  const service = new AuthService({ logger: silent });
  await assert.rejects(
    within(service.initiateDeviceFlow("client"), 2000),
    (error) => error.code === "ETIMEDOUT" && /after 15000ms/.test(error.message),
  );

  console.log("request-timeout tests passed");
  process.exit(0);
  // No catch: a rejection ends the process with its stack trace, which console.error would not
  // show (helpers/quiet-console.js).
})();
