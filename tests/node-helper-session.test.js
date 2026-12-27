"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

// The auth paths persist and delete the refresh token file. Redirect that path into
// a temp directory so running the tests never touches a real Home Connect session.
// One directory per run: two runs at the same time must not delete each other's files.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmm-homeconnect2-session-"));
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));
const testRefreshTokenPath = path.join(tmpDir, "refresh-token.json");
const testRateLimitPath = path.join(tmpDir, "rate-limit.json");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll instead of guessing how long a slow runner needs.
async function waitUntil(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await wait(10);
  }
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "node_helper") {
    return {
      create(definition) {
        return definition;
      },
    };
  }
  if (request.endsWith("module-paths")) {
    const actual = originalLoad.call(this, request, parent, isMain);
    return { ...actual, refreshTokenPath: testRefreshTokenPath, rateLimitPath: testRateLimitPath };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const helper = require("../node_helper");
Module._load = originalLoad;

function resetHelperState() {
  helper.sessionAuthenticated = false;
  helper.authFlowInProgress = false;
  helper.deviceRefreshInFlight = false;
  helper.debugStats = {
    lastApiCallTs: null,
    lastSseEventTs: null,
    lastSseTrafficTs: null,
    apiCounters: {},
  };
  helper.lastDebugStatsBroadcastTs = 0;
  helper.hc = null;
  helper.identifier = null;
  helper.sessionOwnerConfig = null;
  helper.lastAuthFailure = null;
  helper.pendingAuthInfo = null;
  // A fresh coordinator per test: the fetch loop it starts can be replaced on the instance.
  helper.programFetch = null;
  if (helper.fullSnapshotTimer) {
    clearInterval(helper.fullSnapshotTimer);
    helper.fullSnapshotTimer = null;
  }
  helper.setRateLimitUntil(0);
  helper.notifications = {
    REQUEST: "MMM-HomeConnect2_REQUEST",
    EVENT: "MMM-HomeConnect2_EVENT",
  };
  helper.config = null;
}

// globalSession lives in the helper's module scope, so the registered clients are
// read back through the only path that enumerates them: a broadcast.
function registeredInstances() {
  const ids = [];
  const originalSendEventToInstance = helper.sendEventToInstance;
  helper.sendEventToInstance = (identifier) => {
    ids.push(identifier);
  };
  helper.broadcastToAllClients("DEBUG_STATS", {});
  helper.sendEventToInstance = originalSendEventToInstance;
  return ids;
}

(async () => {
  resetHelperState();

  // Session lifecycle flags: a fresh helper is neither authenticated nor busy.
  assert.strictEqual(helper.sessionAuthenticated, false);
  assert.strictEqual(helper.authFlowInProgress, false);

  // Rate limiting is derived from the deadline alone - no state to get out of sync.
  assert.strictEqual(helper.isRateLimited(), false);

  // The clock is set by hand: setRateLimitUntil() also writes the block to disk, and on a busy CI
  // runner that alone outlasted a short real deadline.
  const realDateNow = Date.now;
  let clock = realDateNow();
  Date.now = () => clock;
  try {
    helper.setRateLimitUntil(clock + 250);
    clock += 249;
    assert.strictEqual(helper.isRateLimited(), true);
    clock += 1;
    assert.strictEqual(
      helper.isRateLimited(),
      false,
      "An elapsed rate limit must clear itself without a release timer",
    );
  } finally {
    Date.now = realDateNow;
  }

  helper.setRateLimitUntil(Date.now() + 60 * 1000);
  assert.strictEqual(helper.isRateLimited(), true);
  helper.setRateLimitUntil(0);
  assert.strictEqual(helper.isRateLimited(), false);

  // A block survives a restart: it is saved to disk and restored by init().
  resetHelperState();
  const persistedUntil = Date.now() + 60 * 60 * 1000;
  helper.setRateLimitUntil(persistedUntil);
  assert.strictEqual(JSON.parse(fs.readFileSync(testRateLimitPath, "utf8")).until, persistedUntil);
  helper.globalSession.rateLimitUntil = 0; // what a fresh process starts with
  helper.restoreRateLimit();
  assert.strictEqual(helper.getRateLimitUntil(), persistedUntil);

  // While blocked, the session start neither reads the token nor calls the API;
  // it waits for the block to end and tells the display why.
  const deferStatuses = [];
  let tokenReads = 0;
  const emitInitStatusBeforeDefer = helper.emitInitStatus;
  const authServiceBeforeDefer = helper.authService;
  helper.emitInitStatus = (status, payload = {}) => deferStatuses.push({ status, ...payload });
  helper.authService = {
    readRefreshTokenFromFile: () => {
      tokenReads += 1;
      return "token";
    },
  };
  helper.checkTokenAndInitialize("display-1");
  assert.strictEqual(tokenReads, 0);
  assert.ok(helper.rateLimitDeferTimer, "the start is scheduled for the end of the block");
  assert.strictEqual(deferStatuses[0].status, "device_error");
  assert.strictEqual(deferStatuses[0].isRateLimit, true);
  assert.strictEqual(deferStatuses[0].identifier, "display-1");
  assert.ok(deferStatuses[0].rateLimitSeconds > 3500);

  // A display connecting meanwhile gets the same notice instead of "loading".
  helper.handleConfigNotificationSubsequent("display-2");
  assert.strictEqual(deferStatuses[1].identifier, "display-2");
  assert.strictEqual(deferStatuses[1].isRateLimit, true);

  clearTimeout(helper.rateLimitDeferTimer);
  helper.rateLimitDeferTimer = null;
  helper.emitInitStatus = emitInitStatusBeforeDefer;
  helper.authService = authServiceBeforeDefer;

  // Lifting the block removes the file; an elapsed file restores nothing.
  helper.setRateLimitUntil(0);
  assert.strictEqual(fs.existsSync(testRateLimitPath), false);
  fs.writeFileSync(testRateLimitPath, JSON.stringify({ until: Date.now() - 1000 }));
  helper.restoreRateLimit();
  assert.strictEqual(helper.isRateLimited(), false);
  fs.rmSync(testRateLimitPath, { force: true });

  // Debug stats record the latest traffic timestamps and API counts.
  resetHelperState();
  const originalDateNow = Date.now;
  const originalBroadcastDebugStats = helper.broadcastDebugStats;
  const fakeTimes = [1000, 1600, 2200, 2300];
  Date.now = () => fakeTimes.shift();
  helper.broadcastDebugStats = () => {};

  helper.recordSseEvent();
  helper.recordSseKeepAlive();
  helper.recordApiCall("homeappliances");
  helper.recordApiCall("homeappliances");

  Date.now = originalDateNow;

  assert.strictEqual(helper.debugStats.lastSseEventTs, 1000);
  assert.strictEqual(helper.debugStats.lastSseTrafficTs, 1600);
  assert.strictEqual(helper.debugStats.lastApiCallTs, 2300);
  assert.deepStrictEqual(helper.debugStats.apiCounters, { homeappliances: 2 });

  // Debug stats go only to displays that show the debug panel; without one nothing is sent.
  // Bursts are throttled so a busy SSE stream cannot re-render per event - but a forced
  // call (a debug display that just connected) always goes out.
  resetHelperState();
  helper.broadcastDebugStats = originalBroadcastDebugStats;
  const debugSends = [];
  const originalSendEventToInstanceForDebug = helper.sendEventToInstance;
  helper.sendEventToInstance = (identifier, notification, payload) => {
    if (notification === "DEBUG_STATS") {
      debugSends.push({ identifier, payload });
    }
  };
  helper.globalSession.clientInstances.clear();
  helper.globalSession.debugInstances.clear();
  helper.globalSession.clientInstances.add("plain");

  helper.recordSseEvent();
  helper.broadcastDebugStats(true);
  assert.strictEqual(debugSends.length, 0, "No display with a debug panel: no DEBUG_STATS at all");

  helper.globalSession.clientInstances.add("debug");
  helper.globalSession.debugInstances.add("debug");
  helper.globalSession.debugInstances.add("gone"); // registered once, display since released
  helper.lastDebugStatsBroadcastTs = 0;
  helper.recordSseEvent();
  helper.recordSseEvent();
  helper.recordSseEvent();
  assert.deepStrictEqual(
    debugSends.map((send) => send.identifier),
    ["debug"],
    "Bursts of events must collapse into one send, only to the debug display",
  );
  assert.strictEqual("rateLimitUntil" in debugSends[0].payload.session, false);

  helper.broadcastDebugStats(true);
  assert.strictEqual(debugSends.length, 2, "A forced send must ignore the throttle");

  helper.sendEventToInstance = originalSendEventToInstanceForDebug;
  helper.globalSession.clientInstances.clear();
  helper.globalSession.debugInstances.clear();

  // SSE stale should rebuild subscriptions and then perform one full resync.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  const staleSequence = [];
  helper.deviceService = {
    reconnectEventSubscriptions() {
      staleSequence.push("rebuild");
      return Promise.resolve(true);
    },
    getDevices(callback, options = {}) {
      staleSequence.push("device_refresh_start");
      callback("DEVICES_UPDATE", [{ haId: "ha-1", name: "Washer" }]);
      options.onDetailsRefreshed?.();
    },
  };
  helper.sendSocketNotification = (notification, payload) => {
    if (notification === "MMM-HomeConnect2_EVENT" && payload?.action === "DEVICES_UPDATE") {
      staleSequence.push("device_update_sent");
    }
  };
  const staleOriginalHandleGetActivePrograms = helper.handleGetActivePrograms;
  helper.handleGetActivePrograms = (payload = {}) => {
    staleSequence.push(`program_fetch:${payload.identifier || "unknown"}:${payload.force}:${payload.activeOnly}`);
  };

  helper.handleSseStale({ silenceMs: 71000 });
  await wait(0);

  // The resync asks only running appliances for their program (activeOnly).
  assert.deepStrictEqual(staleSequence, ["rebuild", "device_refresh_start", "program_fetch:sse_watchdog:true:true"]);

  helper.handleGetActivePrograms = staleOriginalHandleGetActivePrograms;

  // During an API rate limit the watchdog only rebuilds SSE; no snapshot spends quota.
  staleSequence.length = 0;
  helper.handleGetActivePrograms = (payload = {}) => {
    staleSequence.push(`program_fetch:${payload.identifier || "unknown"}:${payload.force}`);
  };
  helper.setRateLimitUntil(Date.now() + 60 * 60 * 1000);
  helper.handleSseStale({ silenceMs: 71000 });
  await wait(0);
  assert.deepStrictEqual(staleSequence, ["rebuild"], "A rate-limited watchdog must not start a device refresh");
  helper.setRateLimitUntil(0);
  helper.handleGetActivePrograms = staleOriginalHandleGetActivePrograms;

  // The auth throttle neither lifts nor shortens an API 429 block.
  resetHelperState();
  helper.emitInitStatus = () => {};
  const blockedUntil = Date.now() + 22 * 60 * 60 * 1000;
  helper.setRateLimitUntil(blockedUntil);
  helper.globalSession.lastAuthAttempt = 0;
  assert.strictEqual(helper.checkRateLimit(), true);
  assert.strictEqual(helper.getRateLimitUntil(), blockedUntil, "An allowed auth attempt must keep the 429 block");
  helper.globalSession.lastAuthAttempt = Date.now();
  assert.strictEqual(helper.checkRateLimit(), false);
  assert.strictEqual(helper.getRateLimitUntil(), blockedUntil, "The auth throttle must not shorten the 429 block");
  helper.globalSession.lastAuthAttempt = 0;
  helper.setRateLimitUntil(0);

  // An already authenticated session should start the initial device fetch immediately.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  let immediateGetDevicesCalls = 0;
  helper.deviceService = {
    getDevices() {
      immediateGetDevicesCalls += 1;
    },
  };
  helper.sendSocketNotification = () => {};
  helper.emitInitStatus = () => {};

  helper.handleSessionAlreadyActive();

  assert.strictEqual(immediateGetDevicesCalls, 1);

  // Initial device fetch after HomeConnect init should start immediately and trigger one program snapshot.
  resetHelperState();
  helper.hc = {};
  const initSequence = [];
  helper.deviceService = {
    getDevices(callback, options = {}) {
      immediateGetDevicesCalls += 1;
      initSequence.push("device_refresh_start");
      callback("DEVICES_UPDATE", []);
      options.onDetailsRefreshed?.();
    },
  };
  helper.sendSocketNotification = (notification, payload) => {
    if (notification === "MMM-HomeConnect2_EVENT" && payload?.action === "DEVICES_UPDATE") {
      initSequence.push("device_update_sent");
    }
  };
  helper.emitInitStatus = () => {};
  immediateGetDevicesCalls = 0;
  const originalInitHandleGetActivePrograms = helper.handleGetActivePrograms;
  helper.handleGetActivePrograms = (payload = {}) => {
    initSequence.push(`program_fetch:${payload.identifier || "unknown"}:${payload.force}`);
  };

  helper.handleHomeConnectInitSuccess();

  assert.strictEqual(immediateGetDevicesCalls, 1);
  assert.deepStrictEqual(initSequence, ["device_refresh_start", "program_fetch:initial_sync:false"]);

  helper.handleGetActivePrograms = originalInitHandleGetActivePrograms;

  // Successful init should arm the periodic 30-minute full snapshot refresh.
  resetHelperState();
  helper.hc = {};
  helper.deviceService = {
    getDevices(callback, options = {}) {
      callback("DEVICES_UPDATE", []);
      options.onDetailsRefreshed?.();
    },
  };
  helper.sessionAuthenticated = true;
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const originalHandleGetActiveProgramsForScheduler = helper.handleGetActivePrograms;
  const scheduledIntervals = [];
  global.setInterval = (callback, delay) => {
    const timer = { callback, delay };
    scheduledIntervals.push(timer);
    return timer;
  };
  global.clearInterval = () => {};
  helper.handleGetActivePrograms = () => {};

  try {
    helper.handleHomeConnectInitSuccess();
    helper.handleSessionAlreadyActive();

    assert.strictEqual(scheduledIntervals.length, 1);
    assert.strictEqual(scheduledIntervals[0].delay, 30 * 60 * 1000);
    assert.ok(helper.fullSnapshotTimer);
  } finally {
    helper.clearPeriodicFullSnapshotRefresh();
    helper.handleGetActivePrograms = originalHandleGetActiveProgramsForScheduler;
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }

  // Active-looking devices should enter limited active-program retry loops
  // when the API momentarily reports no active program.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  const washerDevice = {
    haId: "ha-washer",
    name: "Washer",
    type: "Washer",
    connected: true,
    OperationState: "BSH.Common.EnumType.OperationState.Run",
    RemainingProgramTime: { value: "PT10M" },
  };
  helper.deviceService = {
    devices: new Map([["ha-washer", washerDevice]]),
  };
  const scheduledRetries = [];
  helper.activeProgramManager = {
    schedule(devices) {
      scheduledRetries.push(...devices);
    },
    clear() {},
  };
  helper.programService = {
    applyProgramResult() {
      return null;
    },
  };
  helper.fetchActiveProgramForDevice = async () => ({
    haId: "ha-washer",
    success: false,
    error: "No active program",
  });
  helper.broadcastProgramData = () => {};

  await helper.programFetchCoordinator().fetchDevices([washerDevice], "frontend-a");

  assert.strictEqual(scheduledRetries.length, 1);

  // Overlapping forced active-program requests should be deduplicated while one fetch is in flight.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  helper.deviceService = {
    devices: new Map([["ha-1", { haId: "ha-1", name: "Washer" }]]),
  };
  let fetchCalls = 0;
  helper.programFetchCoordinator().runFetch = () => {
    fetchCalls += 1;
  };

  helper.handleGetActivePrograms({
    identifier: "resume-followup",
    haIds: ["ha-1"],
    force: true,
  });
  helper.handleGetActivePrograms({
    identifier: "resume-followup",
    haIds: ["ha-1"],
    force: true,
  });

  assert.strictEqual(fetchCalls, 1);
  assert.strictEqual(helper.programFetchCoordinator().state.inFlight, true);

  // A request for a *different* device arriving while another fetch is in
  // flight is dropped for timing reasons only, not because anything failed -
  // it must be retried automatically as soon as the in-flight fetch finishes,
  // instead of relying on another SSE delta to re-trigger it.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  helper.deviceService = {
    devices: new Map([
      ["ha-1", { haId: "ha-1", name: "Washer", connected: true }],
      ["ha-2", { haId: "ha-2", name: "Dryer", connected: true }],
    ]),
  };
  helper.programService = { applyProgramResult: () => null };
  helper.activeProgramManager = {
    clear() {},
    schedule() {},
  };
  helper.broadcastProgramData = () => {};

  const overlapFetchOrder = [];
  let releaseWasherFetch;
  helper.fetchActiveProgramForDevice = async (haId) => {
    overlapFetchOrder.push(haId);
    if (haId === "ha-1") {
      await new Promise((resolve) => {
        releaseWasherFetch = resolve;
      });
    }
    return { haId, success: false, error: "No active program" };
  };

  helper.handleGetActivePrograms({
    identifier: "resume-followup",
    haIds: ["ha-1"],
    force: true,
  });
  await wait(10); // let the ha-1 fetch start and block on releaseWasherFetch

  helper.handleGetActivePrograms({
    identifier: "sse_program_detected",
    haIds: ["ha-2"],
    force: true,
  });
  await wait(10);

  assert.deepStrictEqual(overlapFetchOrder, ["ha-1"], "ha-2 must not be fetched while ha-1's fetch is in flight");
  assert.strictEqual(helper.programFetchCoordinator().state.pendingHaIds.has("ha-2"), true);

  // A device the running fetch already covers needs nothing queued: its data is
  // on its way, so re-requesting it must not schedule a second round.
  helper.handleGetActivePrograms({
    identifier: "sse_program_detected",
    haIds: ["ha-1"],
    force: true,
  });
  await wait(10);
  assert.strictEqual(helper.programFetchCoordinator().state.pendingHaIds.has("ha-1"), false);
  assert.strictEqual(helper.programFetchCoordinator().state.pendingHaIds.size, 1);

  releaseWasherFetch();
  // The fetch loop pauses 500ms after each device, then its finally block drains the pending queue.
  // Wait until the follow-up fetch has ended as well: left running, it would hit the stubs of a
  // later case (programService = null) and fail there as an unhandled rejection.
  const overlapCoordinator = helper.programFetchCoordinator();
  await waitUntil(() => overlapFetchOrder.length === 2 && !overlapCoordinator.isInFlight());
  assert.strictEqual(overlapCoordinator.isInFlight(), false, "the follow-up fetch must end");

  assert.deepStrictEqual(
    overlapFetchOrder,
    ["ha-1", "ha-2"],
    "ha-2 must be retried automatically once ha-1's fetch finishes",
  );
  assert.strictEqual(helper.programFetchCoordinator().state.pendingHaIds.size, 0);

  helper.programFetchCoordinator().runFetch = () => {};

  // Recently completed forced requests for the same devices should be deduplicated
  // across different frontend instances for a short window.
  resetHelperState();
  helper.hc = {};
  helper.sessionAuthenticated = true;
  helper.deviceService = {
    devices: new Map([["ha-1", { haId: "ha-1", name: "Washer" }]]),
  };
  fetchCalls = 0;
  helper.programFetchCoordinator().runFetch = (devices, _identifier, requestMeta = {}) => {
    fetchCalls += 1;
    if (requestMeta.force) {
      for (const device of devices) {
        helper.programFetchCoordinator().state.lastForcedAt.set(device.haId, Date.now());
      }
    }
    helper.programFetchCoordinator().state.inFlight = false;
    helper.programFetchCoordinator().state.inFlightHaIds.clear();
  };

  helper.handleGetActivePrograms({
    identifier: "frontend-a",
    haIds: ["ha-1"],
    force: true,
  });
  helper.handleGetActivePrograms({
    identifier: "frontend-b",
    haIds: ["ha-1"],
    force: true,
  });

  assert.strictEqual(fetchCalls, 1);

  // Foreign credentials are rejected; every other config difference only keeps the
  // client connected against the session's settings (and is logged).
  resetHelperState();
  const authConfigs = [];
  const acceptLanguages = [];
  const configuredInstances = [];
  const configMismatchStatuses = [];
  const ignoredConfigWarnings = [];
  const originalEmitInitStatus = helper.emitInitStatus;
  const originalWarnAboutIgnoredSessionConfig = helper.warnAboutIgnoredSessionConfig;
  helper.emitInitStatus = (status, payload = {}) => {
    if (payload.isConfigMismatch) {
      configMismatchStatuses.push({ status, payload });
    }
  };
  helper.warnAboutIgnoredSessionConfig = function patched(identifier, clientSessionConfig) {
    ignoredConfigWarnings.push(identifier);
    return originalWarnAboutIgnoredSessionConfig.call(this, identifier, clientSessionConfig);
  };
  helper.authService = {
    setConfig(config) {
      authConfigs.push(config);
    },
  };
  helper.hc = {
    setAcceptLanguage(language) {
      acceptLanguages.push(language);
    },
  };
  helper.handleConfigNotificationFirstTime = (identifier) => {
    configuredInstances.push(`first:${identifier}`);
  };
  helper.handleConfigNotificationSubsequent = (identifier) => {
    configuredInstances.push(`next:${identifier}`);
  };

  helper.handleConfigNotification({
    identifier: "frontend-a",
    clientId: "client-1",
    language: "de",
    logLevel: "info",
    showDeviceIcon: true,
  });

  // Display-only options must not be reported as ignored session settings.
  helper.handleConfigNotification({
    identifier: "frontend-b",
    clientId: "client-1",
    language: "de",
    logLevel: "info",
    showDeviceIcon: false,
    showAlwaysAllDevices: true,
    header: "Another header",
  });

  // Session-relevant difference: the client stays registered, its values are ignored.
  helper.handleConfigNotification({
    identifier: "frontend-c",
    clientId: "client-1",
    language: "de",
    logLevel: "debug",
  });

  // Foreign credentials cannot be served by this session.
  helper.handleConfigNotification({
    identifier: "frontend-d",
    clientId: "client-2",
    language: "de",
    logLevel: "info",
  });

  assert.strictEqual(helper.identifier, "frontend-a");
  assert.strictEqual(helper.config.language, "de");
  assert.strictEqual(helper.config.logLevel, "info");
  assert.strictEqual(helper.sessionOwnerConfig.logLevel, "info");
  assert.deepStrictEqual(configuredInstances, ["first:frontend-a", "next:frontend-b", "next:frontend-c"]);
  assert.strictEqual(authConfigs.length, 1);
  assert.deepStrictEqual(acceptLanguages, ["de", "de", "de"]);
  const registeredAfterDrift = registeredInstances();
  ["frontend-a", "frontend-b", "frontend-c"].forEach((identifier) => {
    assert.ok(registeredAfterDrift.includes(identifier), `${identifier} must stay registered`);
  });
  assert.ok(!registeredAfterDrift.includes("frontend-d"), "The rejected client must not receive broadcasts");
  assert.deepStrictEqual(
    [...helper.globalSession.debugInstances],
    ["frontend-c"],
    "Only the display with logLevel debug shows the debug panel and gets DEBUG_STATS",
  );
  helper.releaseClientInstance("frontend-c");
  assert.strictEqual(helper.globalSession.debugInstances.size, 0, "A released display is forgotten");

  // Exactly one hard rejection, and only for the credential mismatch.
  assert.strictEqual(configMismatchStatuses.length, 1);
  assert.strictEqual(configMismatchStatuses[0].status, "device_error");
  assert.strictEqual(configMismatchStatuses[0].payload.identifier, "frontend-d");
  assert.deepStrictEqual(configMismatchStatuses[0].payload.mismatchKeys, ["clientId"]);
  assert.strictEqual(
    typeof configMismatchStatuses[0].payload.message === "string" &&
      configMismatchStatuses[0].payload.message.length > 0,
    false,
  );

  // Every accepted late client is checked, and only real differences are logged.
  assert.deepStrictEqual(ignoredConfigWarnings, ["frontend-b", "frontend-c"]);

  // After clientId was filled in and MagicMirror restarted, a tab that stayed open
  // reconnects with its old config first. It must not claim the session - else the
  // freshly loaded display is rejected as a credential mismatch.
  resetHelperState();
  const initStatuses = [];
  const firstTimeConfigs = [];
  const originalServerConfigs = helper.serverConfigs;
  helper.emitInitStatus = (status, payload = {}) => {
    initStatuses.push({ status, payload });
  };
  helper.serverConfigs = () => [
    { modules: [{ module: "clock" }, { module: "MMM-HomeConnect2", config: { clientId: "client-new" } }] },
  ];
  helper.handleConfigNotificationFirstTime = (identifier) => {
    firstTimeConfigs.push(identifier);
  };
  helper.handleConfigNotificationSubsequent = () => {};

  helper.startedAt = 1234;
  helper.handleConfigNotification({ identifier: "stale-tab", clientId: "", clientSecret: "" });
  assert.deepStrictEqual(initStatuses, [
    { status: "config_outdated", payload: { identifier: "stale-tab", serverStartedAt: 1234 } },
  ]);
  assert.strictEqual(helper.sessionOwnerConfig, null, "the outdated tab must not open the session");
  assert.ok(!registeredInstances().includes("stale-tab"));

  helper.handleConfigNotification({ identifier: "fresh-tab", clientId: "client-new", clientSecret: "" });
  assert.strictEqual(helper.identifier, "fresh-tab");
  assert.deepStrictEqual(firstTimeConfigs, ["fresh-tab"]);
  assert.ok(!initStatuses.some(({ payload }) => payload.isConfigMismatch), "no mismatch for the current config");

  // The template config without clientId: a clear hint, no session, no auth flow.
  resetHelperState();
  initStatuses.length = 0;
  firstTimeConfigs.length = 0;
  helper.serverConfigs = () => [{ modules: [{ module: "MMM-HomeConnect2", config: { clientId: "" } }] }];
  helper.handleConfigNotification({ identifier: "template-tab", clientId: "", clientSecret: "" });
  assert.deepStrictEqual(initStatuses, [
    { status: "config_incomplete", payload: { identifier: "template-tab", missingKeys: ["clientId"] } },
  ]);
  assert.strictEqual(helper.sessionOwnerConfig, null);
  assert.deepStrictEqual(firstTimeConfigs, []);
  assert.ok(!registeredInstances().includes("template-tab"));

  // Outside MagicMirror there is no server config to compare with - nothing is
  // treated as outdated, only a missing clientId still counts.
  resetHelperState();
  initStatuses.length = 0;
  helper.serverConfigs = () => [undefined, undefined];
  helper.handleConfigNotification({ identifier: "any-tab", clientId: "client-x" });
  assert.deepStrictEqual(initStatuses, []);
  assert.strictEqual(helper.identifier, "any-tab");

  // A tab from before a language change is outdated too: it would otherwise render
  // its old language next to the server's. The entry is found by the module index
  // in MagicMirror's identifier (module_<index>_<name>).
  resetHelperState();
  initStatuses.length = 0;
  firstTimeConfigs.length = 0;
  helper.serverConfigs = () => [
    {
      language: "de",
      modules: [{ module: "clock" }, { module: "MMM-HomeConnect2", config: { clientId: "client-1", header: "x" } }],
    },
  ];
  helper.handleConfigNotification({ identifier: "module_1_MMM-HomeConnect2", clientId: "client-1", language: "en" });
  assert.deepStrictEqual(
    initStatuses.map(({ status }) => status),
    ["config_outdated"],
  );
  // Same language, but a module setting from before the restart: outdated as well.
  initStatuses.length = 0;
  helper.serverConfigs = () => [
    {
      language: "de",
      modules: [
        { module: "clock" },
        { module: "MMM-HomeConnect2", config: { clientId: "client-1", showDeviceIcon: false } },
      ],
    },
  ];
  helper.handleConfigNotification({
    identifier: "module_1_MMM-HomeConnect2",
    clientId: "client-1",
    language: "de",
    showDeviceIcon: true,
  });
  assert.deepStrictEqual(
    initStatuses.map(({ status }) => status),
    ["config_outdated"],
  );
  // The current tab (defaults on top of the server's keys) is accepted.
  initStatuses.length = 0;
  helper.handleConfigNotification({
    identifier: "module_1_MMM-HomeConnect2",
    clientId: "client-1",
    language: "de",
    showDeviceIcon: false,
    progressRefreshIntervalMs: 30000,
  });
  assert.deepStrictEqual(initStatuses, []);
  assert.deepStrictEqual(firstTimeConfigs, ["module_1_MMM-HomeConnect2"]);

  // The session language is MagicMirror's language as loaded on the server - not
  // whatever the first display sends, and not a leftover apiLanguage.
  resetHelperState();
  helper.emitInitStatus = () => {};
  helper.authService = { setConfig() {} };
  helper.deviceService = { setConfig() {} };
  helper.hc = null;
  helper.retiredLanguageOptionReported = false;
  helper.handleConfigNotificationFirstTime = () => {};
  helper.handleConfigNotificationSubsequent = () => {};
  helper.serverConfigs = () => [{ language: "de" }];

  helper.handleConfigNotification({ identifier: "kiosk", clientId: "client-1", language: "en", apiLanguage: "da" });
  assert.strictEqual(helper.config.language, "de");
  assert.strictEqual(helper.sessionOwnerConfig.language, "de");
  assert.strictEqual(helper.retiredLanguageOptionReported, true, "a leftover apiLanguage is reported");

  // Outside MagicMirror the display's language stands in.
  resetHelperState();
  helper.serverConfigs = () => [undefined, undefined];
  helper.handleConfigNotification({ identifier: "kiosk", clientId: "client-1", language: "da" });
  assert.strictEqual(helper.config.language, "da");
  helper.serverConfigs = originalServerConfigs;

  helper.emitInitStatus = originalEmitInitStatus;
  helper.warnAboutIgnoredSessionConfig = originalWarnAboutIgnoredSessionConfig;

  // The scheduled snapshot must stay off the API while a rate-limit backoff is
  // active, and it must not stay disabled forever after a refresh that never
  // settled (e.g. deviceRefreshInFlight left on true after a 429).
  {
    resetHelperState();
    helper.hc = {};
    helper.sessionAuthenticated = true;
    // resetHelperState() does not touch programService, and earlier blocks leave
    // a partial stub behind - install a complete one so nothing in this block
    // trips over a missing method.
    helper.programService = {
      applyProgramResult: () => null,
      broadcastProgramData: () => {},
      handleActiveProgramFetchError: () => {},
    };
    let refreshes = 0;
    helper.deviceService = {
      getDevices(callback, options = {}) {
        refreshes += 1;
        callback("DEVICES_UPDATE", []);
        options.onDetailsRefreshed?.();
      },
    };
    helper.sendSocketNotification = () => {};
    helper.emitInitStatus = () => {};
    const originalGetActivePrograms = helper.handleGetActivePrograms;
    helper.handleGetActivePrograms = () => {};

    const originalSetInterval = global.setInterval;
    const originalClearInterval = global.clearInterval;
    let tick = null;
    global.setInterval = (callback) => {
      tick = callback;
      return { callback };
    };
    global.clearInterval = () => {};

    try {
      helper.schedulePeriodicFullSnapshotRefresh();
      assert.ok(tick, "Expected the periodic snapshot to be scheduled");

      helper.globalSession.clientInstances.clear();
      tick();
      assert.strictEqual(refreshes, 0, "Expected no snapshot without a connected display");
      helper.globalSession.clientInstances.add("display");

      helper.setRateLimitUntil(Date.now() + 120 * 1000);
      tick();
      assert.strictEqual(refreshes, 0, "Expected no snapshot while rate limited");

      helper.setRateLimitUntil(0);
      tick();
      assert.strictEqual(refreshes, 1, "Expected the snapshot to run once the backoff expired");

      // Simulate a refresh that started but never settled.
      helper.deviceRefreshInFlight = true;
      helper.deviceRefreshStartedAt = Date.now();
      tick();
      assert.strictEqual(refreshes, 1, "Expected a running refresh to suppress the snapshot");

      helper.deviceRefreshStartedAt = Date.now() - 10 * 60 * 1000;
      tick();
      assert.strictEqual(refreshes, 2, "Expected a stuck in-flight flag to be cleared and recovered");

      // The monitoring channel limit blocks new streams only: REST and with it the
      // snapshot keep running, and nothing is written to rate_limit.json.
      fs.rmSync(testRateLimitPath, { force: true });
      const HomeConnect = require("../lib/homeconnect-api");
      const hc = new HomeConnect("client", "secret", "refresh");
      hc.scheduleEventSourceRecreate = () => {};
      helper.hc = hc;
      helper.setupHomeConnectRateLimitReporting();
      hc._eventSourceRateLimitInfo.set("device:ha-1", {
        retryAfterSeconds: 600,
        description: "Too many parallel monitoring connections. Maximum is 10",
        limitType: "event",
      });
      hc.handleEventSourceError("device:ha-1", { code: 429, message: "Non-200 status code (429)" });
      assert.strictEqual(helper.isRateLimited(), false, "Expected the channel limit not to engage the backoff");
      assert.strictEqual(fs.existsSync(testRateLimitPath), false, "Expected no persisted block");
      helper.deviceRefreshInFlight = false;
      tick();
      assert.strictEqual(refreshes, 3, "Expected the snapshot to run during the channel limit");
    } finally {
      helper.clearPeriodicFullSnapshotRefresh();
      helper.handleGetActivePrograms = originalGetActivePrograms;
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
      helper.setRateLimitUntil(0);
    }
  }

  // A 429 reported by the API client itself (token endpoint, SSE channels) must
  // engage the shared backoff the REST side honours.
  {
    resetHelperState();
    // resetHelperState() does not touch programService, and earlier blocks leave
    // a partial stub behind - install a complete one so nothing in this block
    // trips over a missing method.
    helper.programService = {
      applyProgramResult: () => null,
      broadcastProgramData: () => {},
      handleActiveProgramFetchError: () => {},
    };
    const listeners = new Map();
    helper.hc = {
      on: (event, cb) => listeners.set(event, cb),
    };
    helper.emitInitStatus = () => {};

    helper.setupHomeConnectRateLimitReporting();
    const before = Date.now();
    listeners.get("rateLimit")({ source: "token", retryAfterSeconds: 300 });

    assert.ok(helper.isRateLimited(), "Expected the client-side 429 to engage the backoff");
    assert.ok(helper.getRateLimitUntil() >= before + 300 * 1000);

    // A shorter window must not shorten an already longer backoff.
    const longWindow = helper.getRateLimitUntil();
    listeners.get("rateLimit")({ source: "sse:device:ha-1", retryAfterSeconds: 30 });
    assert.strictEqual(helper.getRateLimitUntil(), longWindow);

    helper.setRateLimitUntil(0);
  }

  // Init failures after a successful token (saved or freshly obtained) are owned
  // by handleHomeConnectInitError: exactly one retry loop, no auth error on top,
  // and no unhandled rejection escaping into MagicMirror's uncaughtException log.
  {
    const hcModulePath = require.resolve("../lib/homeconnect-api.js");
    const originalHcModule = require.cache[hcModulePath];
    const initBehaviour = () => Promise.reject(new Error("getaddrinfo ENOTFOUND api.home-connect.com"));
    class FakeHomeConnect {
      on() {}
      init() {
        return initBehaviour();
      }
    }
    require.cache[hcModulePath] = { id: hcModulePath, filename: hcModulePath, loaded: true, exports: FakeHomeConnect };

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const originalAuthService = helper.authService;
    const originalDeviceService = helper.deviceService;
    const originalProgramService = helper.programService;
    const originalEmitAuthStatus = helper.emitAuthStatus;
    const originalEmitInitStatus = helper.emitInitStatus;
    const authStatuses = [];
    const initStatuses = [];

    const settle = async () => {
      await wait(0);
      await wait(0);
    };
    const clearRetryTimers = () => {
      helper.clearHomeConnectInitRetry();
      if (helper.headlessAuthRetryTimer) {
        clearTimeout(helper.headlessAuthRetryTimer);
        helper.headlessAuthRetryTimer = null;
      }
    };

    try {
      resetHelperState();
      helper.config = { clientId: "id", clientSecret: "secret" };
      helper.deviceService = null;
      helper.programService = null;
      helper.emitAuthStatus = (status) => authStatuses.push(status);
      helper.emitInitStatus = (status, payload) => initStatuses.push({ status, payload });

      // Fresh device-flow token, then a transient init failure.
      helper.initializationAttempts = 0;
      helper.maxInitAttempts = 3;
      helper.authService = {
        headlessAuth: async () => ({ refresh_token: "fresh-refresh", access_token: "fresh-access" }),
      };
      await helper.initWithHeadlessAuth();
      await settle();

      assert.ok(helper.hcInitRetryTimer, "Expected the transient init failure to schedule an init retry");
      assert.strictEqual(
        helper.headlessAuthRetryTimer || null,
        null,
        "A failed init after successful device flow must not also schedule a headless auth retry",
      );
      assert.ok(
        !authStatuses.includes("error"),
        `A network failure during init is not an authentication failure (auth statuses: ${authStatuses.join(",")})`,
      );
      const hcErrorStatus = initStatuses.find((entry) => entry.status === "hc_error");
      assert.ok(hcErrorStatus, "Expected the init failure to be reported as hc_error");
      assert.strictEqual(hcErrorStatus.payload.retryInSeconds, 5, "Expected hc_error to carry the retry delay");
      assert.ok(hcErrorStatus.payload.message.includes("ENOTFOUND"));
      assert.strictEqual(helper.authFlowInProgress, false);
      clearRetryTimers();

      // A genuine device-flow failure still takes the headless retry path.
      authStatuses.length = 0;
      helper.initializationAttempts = 0;
      helper.authService = {
        headlessAuth: async () => {
          throw new Error("expired_token");
        },
      };
      await helper.initWithHeadlessAuth();
      assert.ok(helper.headlessAuthRetryTimer, "Expected a device-flow failure to schedule a headless retry");
      assert.ok(authStatuses.includes("error"), "Expected a device-flow failure to be reported as auth error");
      clearRetryTimers();

      // A clientId Home Connect does not know: reported once, never retried.
      authStatuses.length = 0;
      helper.initializationAttempts = 0;
      helper.authService = {
        headlessAuth: async () => {
          throw Object.assign(new Error("Device authorization failed (HTTP 400): unauthorized_client"), {
            oauthError: "unauthorized_client",
          });
        },
      };
      await helper.initWithHeadlessAuth();
      assert.strictEqual(helper.headlessAuthRetryTimer || null, null, "An invalid clientId must not be retried");
      assert.deepStrictEqual(authStatuses, ["error"]);
      assert.strictEqual(helper.authFlowInProgress, false);

      // A display that connects after the failure still learns about it.
      const lateStatuses = [];
      helper.emitAuthStatus = (status, payload, options) => lateStatuses.push({ status, payload, options });
      // Earlier cases stub this method on the helper; use the real one.
      require("../lib/client-sessions").handleConfigNotificationSubsequent.call(helper, "late-display");
      assert.deepStrictEqual(lateStatuses, [
        {
          status: "error",
          payload: {
            message: "Device authorization failed (HTTP 400): unauthorized_client",
            reason: "invalid_client",
            identifier: "late-display",
          },
          options: { broadcast: false, targetIdentifier: "late-display" },
        },
      ]);
      helper.emitAuthStatus = (status) => authStatuses.push(status);

      // A tab opened (or reopened) while the user is still logging in gets the
      // QR code of the running flow, with the remaining validity - not just
      // "authentication in progress".
      const sentEvents = [];
      const originalSendEventToInstance = helper.sendEventToInstance;
      helper.sendEventToInstance = (identifier, action, data) => sentEvents.push({ identifier, action, data });
      helper.pendingAuthInfo = {
        payload: { status: "waiting", user_code: "ABCD-1234", expires_in: 1800, expires_in_minutes: 30 },
        issuedAt: Date.now() - 10 * 60 * 1000,
      };
      require("../lib/client-sessions").notifyAuthInProgress.call(helper, "reopened-tab");
      helper.sendEventToInstance = originalSendEventToInstance;
      assert.strictEqual(sentEvents.length, 1);
      assert.strictEqual(sentEvents[0].identifier, "reopened-tab");
      assert.strictEqual(sentEvents[0].action, "AUTH_INFO");
      assert.strictEqual(sentEvents[0].data.user_code, "ABCD-1234");
      assert.strictEqual(sentEvents[0].data.expires_in_minutes, 20);
      assert.ok(Math.abs(sentEvents[0].data.expires_in - 1200) <= 1);
      assert.strictEqual(helper.pendingAuthInfo.payload.expires_in, 1800, "the stored flow stays unchanged");
      helper.pendingAuthInfo = null;

      // Without a login code (session start with the saved token) a repeated
      // CONFIGURE must not switch the display into the login view.
      const startStatuses = [];
      const emitInitStatusBeforeRepeat = helper.emitInitStatus;
      helper.emitInitStatus = (status, payload) => startStatuses.push({ status, identifier: payload?.identifier });
      require("../lib/client-sessions").notifyAuthInProgress.call(helper, "page-load");
      helper.emitInitStatus = emitInitStatusBeforeRepeat;
      assert.deepStrictEqual(startStatuses, [{ status: "initializing", identifier: "page-load" }]);

      // Saved token at boot, network not up yet: retry scheduled, nothing unhandled.
      helper.authService = Object.assign(Object.create(originalAuthService), {
        readRefreshTokenFromFile: () => "saved-refresh",
      });
      helper.checkTokenAndInitialize();
      await settle();
      assert.ok(helper.hcInitRetryTimer, "Expected the boot-time init failure to schedule an init retry");
      assert.deepStrictEqual(unhandled, [], "Init failures must not surface as unhandled rejections");
      clearRetryTimers();
    } finally {
      helper.deviceService = originalDeviceService;
      helper.programService = originalProgramService;
      helper.authService = originalAuthService;
      helper.emitAuthStatus = originalEmitAuthStatus;
      helper.emitInitStatus = originalEmitInitStatus;
      clearRetryTimers();
      helper.hc = null;
      process.removeListener("unhandledRejection", onUnhandled);
      if (originalHcModule) {
        require.cache[hcModulePath] = originalHcModule;
      } else {
        delete require.cache[hcModulePath];
      }
    }
  }

  // Routine resyncs (activeOnly) ask only running appliances for their program:
  // an idle one answers with a 404 - quota spent, and an error counted towards
  // Home Connect's "10 failed requests in a row" block.
  {
    const { ProgramFetchCoordinator } = require("../lib/program-fetch-coordinator");
    const devices = new Map([
      [
        "ha-run",
        { haId: "ha-run", name: "Washer", connected: true, OperationState: "BSH.Common.EnumType.OperationState.Run" },
      ],
      [
        "ha-idle",
        { haId: "ha-idle", name: "Dryer", connected: true, OperationState: "BSH.Common.EnumType.OperationState.Ready" },
      ],
      [
        "ha-off",
        {
          haId: "ha-off",
          name: "Oven",
          connected: true,
          OperationState: "BSH.Common.EnumType.OperationState.Inactive",
        },
      ],
    ]);
    const fetched = [];
    const coordinator = new ProgramFetchCoordinator({
      session: { rateLimitUntil: 0, lastActiveProgramFetch: 0, MIN_ACTIVE_PROGRAM_INTERVAL: 0 },
      getHc: () => ({}),
      getDeviceService: () => ({ devices }),
      getProgramService: () => null,
      getActiveProgramManager: () => null,
      isRateLimited: () => false,
      emitInitStatus: () => {},
      emitRateLimitNotice: () => {},
      runFetch: (targetDevices) => fetched.push(targetDevices.map((device) => device.haId)),
      fetchOne: async () => ({}),
      broadcastProgramData: () => {},
      handleError: () => {},
    });

    coordinator.request({ identifier: "scheduled_snapshot", force: true, activeOnly: true });
    assert.deepStrictEqual(fetched, [["ha-run"]]);

    // Without activeOnly (first sync after start) every appliance is asked.
    coordinator.reset();
    fetched.length = 0;
    coordinator.request({ identifier: "initial_sync" });
    assert.deepStrictEqual(fetched, [["ha-run", "ha-idle", "ha-off"]]);

    // Nothing running: no request at all.
    coordinator.reset();
    fetched.length = 0;
    devices.delete("ha-run");
    coordinator.request({ identifier: "scheduled_snapshot", force: true, activeOnly: true });
    assert.deepStrictEqual(fetched, []);
  }

  // A rate-limit block holds for forced active-program requests too (SSE, follow-ups):
  // during it every call could only draw another 429.
  {
    const { ProgramFetchCoordinator } = require("../lib/program-fetch-coordinator");
    const fetched = [];
    const statuses = [];
    const coordinator = new ProgramFetchCoordinator({
      session: { rateLimitUntil: Date.now() + 60000, lastActiveProgramFetch: 0, MIN_ACTIVE_PROGRAM_INTERVAL: 0 },
      getHc: () => ({}),
      getDeviceService: () => ({ devices: new Map([["ha-run", { haId: "ha-run", connected: true }]]) }),
      getProgramService: () => null,
      getActiveProgramManager: () => null,
      isRateLimited: () => true,
      emitInitStatus: (status) => statuses.push(status),
      request: () => {},
      runFetch: (targetDevices) => fetched.push(targetDevices.map((device) => device.haId)),
      fetchOne: async () => ({}),
      broadcastProgramData: () => {},
      handleError: () => {},
    });

    coordinator.request({ identifier: "sse_program_detected", haIds: ["ha-run"], force: true });
    assert.deepStrictEqual(fetched, [], "A forced request must not reach the API during a block");
    assert.deepStrictEqual(statuses, [], "A skipped background request must not flash a notice on the displays");
  }

  console.log("node-helper-session.test.js OK");
})();
