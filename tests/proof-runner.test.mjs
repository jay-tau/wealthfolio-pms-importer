import { actOnSeededListing, driveDrop, setYahooPriceSymbol } from "../spike/realhost-runner.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  bounded, checkPrivateContainer, checkServerIdentity, dockerDeadline, finishPrivateServer, forwardPrivate, privateBrowserArgs, privateCleanup, privateContainerArgs,
  privateHandshake, privateNetworkArgs, privateRoute, proofEnv, removeScratch, requestPrivate, requireProofBridge, requireRootfulLinuxDocker,
} from "../spike/proof-safety.mjs";
import { DEFAULT_IMAGE, PROXY_VARIABLES } from "../spike/safety.mjs";

test("private runner builds isolated container and browser commands", async () => {
  const network = "internal-test";
  const origin = "http://127.0.0.1:19001";
  const args = privateContainerArgs({ nonce: "fixture", network, logsDir: "/data/run", origin, uid: 1000, gid: 1000 });
  for (const [flag, value] of [["--log-driver", "none"], ["--network", network], ["--dns", "127.0.0.1"], ["--memory", "2g"], ["--memory-swap", "2g"],
    ["--tmpfs", "/data:rw,nosuid,nodev,uid=1000,gid=1000,mode=0700"], ["--sysctl", "net.ipv6.conf.all.disable_ipv6=1"]]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  assert.ok(!args.includes("-p"));
  assert.ok(!args.includes("--mount"));
  assert.ok(args.includes("WF_AUTH_PASSWORD_HASH"));
  assert.ok(!args.some((arg) => arg.startsWith("WF_AUTH_PASSWORD_HASH=")));
  assert.deepEqual(args.filter((arg) => arg.startsWith("WF_CORS_ALLOW_ORIGINS=")), [`WF_CORS_ALLOW_ORIGINS=${origin}`]);
  assert.ok(!args.some((arg) => arg.startsWith("WF_AUTH_REQUIRED=")));
  for (const key of PROXY_VARIABLES) assert.ok(args.includes(`${key}=`));
  assert.equal(args.at(-1), DEFAULT_IMAGE);
  assert.deepEqual(privateNetworkArgs(network), ["network", "create", "--driver", "bridge", "--internal", network]);
  assert.deepEqual(dockerDeadline(), { timeout: 30000, killSignal: "SIGKILL" });
  const image = "sha256:" + "a".repeat(64);
  const net = { Internal: true, Driver: "bridge", EnableIPv6: false, Id: "test-id" };
  const container = { Image: image, HostConfig: { NetworkMode: network, LogConfig: { Type: "none" }, Tmpfs: { "/data": "tmpfs" }, Privileged: false },
    NetworkSettings: { Networks: { [network]: { NetworkID: net.Id, IPAddress: "172.20.0.2" } } } };
  assert.equal(checkPrivateContainer(container, image, network, net), "172.20.0.2");
  assert.throws(() => checkPrivateContainer({ ...container, Image: "other" }, image, network, net), /image/);
  assert.throws(() => checkPrivateContainer(container, image, network, { ...net, Internal: false }), /network/);
  assert.throws(() => checkServerIdentity({ logsDir: "foreign" }, "expected"), /server-identity/);
  assert.doesNotThrow(() => checkServerIdentity({ logsDir: "expected" }, "expected"));
  assert.deepEqual(privateHandshake(Buffer.from([5, 1, 0])), Buffer.from([5, 255]));
  assert.equal(privateHandshake(Buffer.from("GET /api/v1/healthz HTTP/1.1")), undefined);
  const chromium = privateBrowserArgs(18088);
  assert.ok(chromium.includes("--proxy-server=socks5://127.0.0.1:18088"));
  assert.ok(chromium.includes("--proxy-bypass-list=<-loopback>;127.0.0.1:18088"));
  assert.ok(chromium.includes("--disable-quic"));
  assert.ok(chromium.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
  assert.ok(!chromium.includes("--no-proxy-server"));
  await assert.rejects(bounded(new Promise(() => {}), 1, "browser-close"), /browser-close/);
});

test("private forwarding requires rootful Linux Docker and the exact proof bridge route", () => {
  const info = { ID: "fixture-engine", OSType: "linux", OperatingSystem: "Fixture Linux", Name: "fixture", SecurityOptions: ["name=seccomp"] };
  const check = (changes, platform = "linux") => requireRootfulLinuxDocker(() => JSON.stringify({ ...info, ...changes }), platform);
  assert.doesNotThrow(() => check({}));
  for (const changes of [{ ID: "   " }, { OSType: "windows" }, { OperatingSystem: "Docker Desktop" }, { Name: "docker-desktop" },
    { SecurityOptions: ["name=rootless"] }, { SecurityOptions: undefined }, { OperatingSystem: undefined }]) {
    assert.throws(() => check(changes), { message: "docker-platform" });
  }
  assert.throws(() => check({}, "darwin"), { message: "docker-platform" });
  assert.throws(() => requireRootfulLinuxDocker(() => "bad JSON", "linux"), { message: "docker-platform" });
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
    assert.throws(() => requireRootfulLinuxDocker(() => JSON.stringify(info)), { message: "docker-platform" });
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
  const id = "a123abcdef45" + "0".repeat(52);
  const address = "172.20.0.2";
  const route = { dst: address, dev: "br-a123abcdef45" };
  assert.doesNotThrow(() => requireProofBridge(address, id, (argv) => {
    assert.deepEqual(argv, ["-j", "-4", "route", "get", address]);
    return JSON.stringify([route]);
  }));
  for (const change of [{ dev: "tun0" }, { dev: "br-a123abcdef46" }, { gateway: "172.20.0.1" }, { type: "local" }, { dst: "172.20.0.3" }]) {
    assert.throws(() => requireProofBridge(address, id, () => JSON.stringify([{ ...route, ...change }])), { message: "network-route" });
  }
  assert.throws(() => requireProofBridge(address, id, () => { throw new Error("not found"); }), { message: "network-route" });
  assert.throws(() => requireProofBridge(address, id, () => JSON.stringify({ length: 1, 0: route })), { message: "network-route" });
  assert.throws(() => requireProofBridge(address, id, () => JSON.stringify([route, route])), { message: "network-route" });
  assert.throws(() => requireProofBridge("not-an-ip", id, () => JSON.stringify([{ ...route, dst: "not-an-ip" }])), { message: "network-route" });
  assert.throws(() => requireProofBridge(address, "short", () => JSON.stringify([{ ...route, dev: "br-short" }])), { message: "network-route" });
});

test("private route refuses foreign origins and answers ticker searches locally", () => {
  const base = "http://127.0.0.1:18088";
  const seed = { PROOF01: "asset-id" };
  for (const url of ["http://127.0.0.1:9999", "http://10.0.0.5", "https://example.test", "ws://127.0.0.1:9999", "https://127.0.0.1:18088"]) {
    assert.deepEqual(privateRoute(base, url, "GET", seed), { action: "abort" });
  }
  const path = "/api/v1/market-data/search?query=";
  assert.deepEqual(privateRoute(base, base + path + "INE000X01014", "GET", seed), { action: "fulfill", json: [] });
  assert.deepEqual(privateRoute(base, base + "/api/v1/alternate?query=INE000X01014", "GET", seed, new Set(["INE000X01014"])), { action: "fulfill", json: [] });
  assert.equal(privateRoute(base, base + path + "PROOF01", "GET", seed).json[0].existingAssetId, seed.PROOF01);
  assert.deepEqual(privateRoute(base, base + "/api/v1/holdings", "GET", seed), { action: "continue" });
});

test("proof curates startup and helper environments and never forwards private HTTP error text", async () => {
  const env = { PATH: "/bin", HOME: "/fixture", PMS_SPIKE_PORT: "19099", PMS_PROOF_DIR: "secret", NODE_OPTIONS: "secret",
    DEBUG_FILE: "secret", DEBUG: "secret", NODE_DEBUG: "secret", PWDEBUG: "secret", SELENIUM_REMOTE_URL: "secret",
    NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "secret", DOCKER_HOST: "unix:///fixture", PLAYWRIGHT_BROWSERS_PATH: "/fixture" };
  const helpers = { PATH: "/bin", HOME: "/fixture", DOCKER_HOST: env.DOCKER_HOST, PLAYWRIGHT_BROWSERS_PATH: "/fixture" };
  assert.deepEqual(proofEnv(env), helpers);
  assert.deepEqual(proofEnv(env, true), { ...helpers, PMS_SPIKE_PORT: "19099" });
  const send = (status, text = '{"private":"sentinel"}', cookies = [], cookie) => (options, reply) => {
    assert.equal(options.hostname, "127.0.0.1");
    assert.equal(options.agent, false);
    assert.equal(options.headers.cookie, cookie);
    const req = new EventEmitter();
    req.end = () => {
      const response = new EventEmitter();
      response.statusCode = status;
      response.headers = { "set-cookie": cookies };
      response.setEncoding = () => {};
      response.resume = () => {};
      reply(response);
      response.emit("data", text);
      response.emit("end");
    };
    return req;
  };
  const get = (path, options) => requestPrivate(18088, "GET", `/api/v1/${path}`, undefined, undefined, options);
  assert.deepEqual(await get("settings", { send: send(200) }), { private: "sentinel" });
  assert.equal(await get("healthz", { send: send(200) }), undefined);
  await assert.rejects(get("settings", { send: send(302) }), { message: "http" });
  await assert.rejects(get("settings", { send: send(500) }), { message: "http" });
  await assert.rejects(get("settings", { send: send(401) }), { message: "http" });
  await get("settings", { send: send(401), expectUnauthorized: true });
  await assert.rejects(get("settings", { send: send(200), expectUnauthorized: true }), { message: "http" });
  const session = {};
  const login = (send) => requestPrivate(18088, "POST", "/api/v1/auth/login", { password: "fixture" }, undefined, { session, send });
  await assert.rejects(login(send(200, '{"authenticated":true}')), { message: "http" });
  await login(send(200, '{"authenticated":true}', ["wf_session=a.b.c; HttpOnly; SameSite=Lax; Path=/api"]));
  assert.deepEqual(await get("settings", { session, send: send(200, '{"ok":true}', ["wf_session=d.e.f; HttpOnly"], "wf_session=a.b.c") }), { ok: true });
  assert.equal(session.value, "d.e.f");
});

test("cleanup tracks an interrupted container create and retries scratch removal", async () => {
  const id = "a".repeat(64);
  const commands = [];
  const cleanup = privateCleanup((args) => {
    commands.push(args);
    return { ok: true, stdout: args[0] === "ps" ? id : "" };
  }, "unix:///fixture", "nonce");
  assert.equal(cleanup.run().ok, true);
  assert.deepEqual(commands, [["ps", "--all", "--quiet", "--no-trunc", "--filter", "label=pms-realhost=nonce"], ["rm", "--force", id]]);
  let probes = 0;
  const failed = privateCleanup((args) => {
    if (args.at(-1) === `id=${id}`) probes++;
    return { ok: args[0] === "ps", stdout: args[0] === "ps" ? id : "" };
  }, "unix:///fixture", "nonce");
  assert.equal(failed.run().ok, false);
  assert.equal(failed.recoveryId(), id);
  assert.equal(probes, 5);
  let tries = 0;
  assert.equal(await removeScratch("/var/tmp/fixture", async () => { if (++tries < 3) throw new Error(); }), true);
  assert.equal(tries, 3);
  assert.equal(await removeScratch("/var/tmp/fixture", async () => { throw new Error(); }), false);
});

test("private cleanup polls for Docker auto-removal after rm fails", () => {
  const id = "a".repeat(64);
  let probes = 0;
  const cleanup = privateCleanup((args, options) => {
    if (args[0] === "rm") return { ok: false };
    assert.deepEqual(args, ["ps", "--all", "--quiet", "--no-trunc", "--filter", `id=${id}`]);
    assert.equal(options.timeout, 500);
    return { ok: true, stdout: ++probes < 3 ? id : "" };
  }, "unix:///fixture", "nonce");
  cleanup.track(id);
  assert.equal(cleanup.run().ok, true);
  assert.equal(cleanup.run().ok, true);
  assert.equal(probes, 3);
});

test("private cleanup retries removal when ps fails with empty stdout", () => {
  const id = "a".repeat(64);
  let removes = 0;
  const cleanup = privateCleanup((args) => {
    if (args[0] === "rm") return { ok: ++removes === 2 };
    assert.equal(args[0], "ps");
    return { ok: false, stdout: "" };
  }, "unix:///fixture", "nonce");
  cleanup.track(id);
  assert.equal(cleanup.run().ok, false);
  assert.equal(cleanup.run().ok, true);
  assert.equal(removes, 2);
});

test("private phase closes the relay and removes the bridge before waiting on Chromium", async () => {
  const calls = [];
  const cleanup = { run: () => { calls.push("container"); return { ok: true }; } };
  assert.equal(await finishPrivateServer(cleanup, async () => calls.push("forward"), () => { calls.push("network"); return true; },
    async () => { calls.push("browser"); }), true);
  assert.deepEqual(calls, ["forward", "container", "network", "browser"]);
  assert.equal(await finishPrivateServer({ run: () => ({ ok: false }) }, undefined, () => true, async () => {}), false);
  const failures = [];
  await assert.rejects(finishPrivateServer({ run: () => ({ ok: true }) }, async () => { throw new Error("network-route"); },
    () => false, async () => {}, () => failures.push("cleanup")), { message: "network-route" });
  assert.deepEqual(failures, []);
});


test("relay checks every upstream connection and latches a route change before dialing", { skip: typeof process.getuid !== "function" }, async () => {
  const id = "a123abcdef45" + "0".repeat(52);
  const address = "172.20.0.2";
  let device = "br-a123abcdef45";
  const uid = process.getuid();
  let peerOwner = uid;
  let peerPort = "46A8";
  let readFails = false;
  let accept;
  const calls = [];
  const sockets = [];
  const socket = () => {
    const peer = Object.assign(new EventEmitter(), {
      destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        queueMicrotask(() => this.emit("close"));
      },
      pause() {},
      unshift() {},
      resume() {},
      pipe(peer) { return peer; },
    });
    sockets.push(peer);
    return peer;
  };
  const forward = await forwardPrivate(18088, address, () => {
    calls.push("route");
    requireProofBridge(address, id, () => JSON.stringify([{ dst: address, dev: device }]));
  }, {
    readTcp(path) {
      assert.equal(path, "/proc/net/tcp");
      if (readFails) throw new Error("stub unreadable table");
      return [
        `0: 0100007F:46A8 0100007F:DEAD 01 0:0 0:0 0 ${uid} 0 1`,
        `1: 0100007F:BEEF 0100007F:46A8 01 0:0 0:0 0 ${uid} 0 2`,
        `2: 0100007F:DEAD 0100007F:${peerPort} 01 0:0 0:0 0 ${peerOwner} 0 3`,
      ].join("\n");
    },
    listen: (onClient) => {
      accept = onClient;
      return Object.assign(new EventEmitter(), {
        listen(port, host, ready) { assert.equal(port, 18088); assert.equal(host, "127.0.0.1"); ready(); },
        close(done) { calls.push("relay close"); done(); },
      });
    },
    dial: (options) => {
      assert.deepEqual(options, { host: address, port: 8088 });
      calls.push("dial");
      return socket();
    },
  });
  const connectClient = (remoteAddress = "127.0.0.1") => {
    const client = Object.assign(socket(), { remoteAddress, localAddress: "127.0.0.1", remotePort: 57005, localPort: 18088 });
    accept(client);
    client.emit("data", Buffer.from("GET / HTTP/1.1"));
    return client;
  };
  peerOwner = uid + 1;
  assert.equal(connectClient().destroyed, true);
  peerOwner = uid;
  assert.equal(connectClient("127.0.0.2").destroyed, true);
  peerPort = "FFFF";
  assert.equal(connectClient().destroyed, true);
  peerPort = "46A8";
  readFails = true;
  assert.equal(connectClient().destroyed, true);
  readFails = false;
  assert.deepEqual(calls, []);
  connectClient();
  connectClient();
  assert.doesNotThrow(forward.check);
  device = "tun0";
  connectClient();
  assert.equal(sockets.length, 9);
  assert.ok(sockets.every((peer) => peer.destroyed));
  assert.equal(calls.includes("relay close"), false);
  device = "br-a123abcdef45";
  assert.equal(connectClient().destroyed, true);
  assert.equal(calls.includes("relay close"), false);
  await assert.rejects(finishPrivateServer({ run: () => { calls.push("container"); return { ok: true }; } },
    forward.close, () => { calls.push("bridge"); return true; }, async () => calls.push("browser")), { message: "network-route" });
  assert.throws(forward.check, { message: "network-route" });
  assert.deepEqual(calls, ["route", "dial", "route", "dial", "route", "relay close", "container", "bridge", "browser"]);
});

test("the real-host picker matches whole tickers and never acts on the next card after removal", (t) => {
  const clicks = [];
  const radio = (symbol, group) => ({
    checked: false,
    getAttribute: () => symbol,
    click() {
      for (const input of group) input.checked = input === this;
      clicks.push(symbol);
    },
  });
  const makeCard = (isin) => {
    const radios = [];
    for (const symbol of ["EXIND ALT", "EXIND", "EXIND\0ALT"]) radios.push(radio(symbol, radios));
    return {
      dataset: { isin }, textContent: "",
      querySelectorAll: (selector) => selector === "button"
        ? [{ textContent: "Confirm this listing", click: () => clicks.push(radios.find((input) => input.checked)?.getAttribute("data-symbol")) }]
        : radios,
    };
  };
  const first = makeCard("INE000X01014");
  const next = makeCard("INE000Y01012");
  const cards = [first, next];
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelectorAll: () => cards } });
  t.after(() => { delete globalThis.document; });
  const target = { isin: first.dataset.isin, symbol: "EXIND" };
  actOnSeededListing(target);
  cards.shift();
  assert.equal(actOnSeededListing(target), undefined);
  for (const symbol of ["EXIND ALT", "EXIND\0ALT"]) actOnSeededListing({ isin: next.dataset.isin, symbol });
  assert.deepEqual(clicks, ["EXIND", "EXIND ALT", "EXIND\0ALT"]);
  assert.equal(actOnSeededListing({ isin: next.dataset.isin, symbol: "EXIND\0ALT" }), "confirmed");
  assert.equal(clicks.at(-1), "EXIND\0ALT");
});

test("realhost waits for an enabled input and a new drop in both modes", async (t) => {
  let dropId;
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    querySelector: () => ({ getAttribute: () => dropId }),
  } });
  t.after(() => { delete globalThis.document; });
  for (const detail of [false, true]) {
    dropId = "2";
    const files = ["example.csv"];
    let enabled = false;
    let checkedDropId = false;
    let uploaded = false;
    const locators = {
      'input[type="file"]:enabled': {
        waitFor: async () => { enabled = true; },
        setInputFiles: async (given) => {
          assert.ok(enabled);
          assert.equal(given, files);
          uploaded = true;
        },
      },
      "[data-drop-id]": { getAttribute: async () => dropId },
      "[data-verdict]": { count: async () => 1, getAttribute: async () => "differs" },
      "[data-import]": { isEnabled: async () => false },
    };
    const frame = {
      getByRole: () => ({ count: async () => 0 }),
      locator: (selector) => locators[selector],
      waitForFunction: async (predicate, previous) => {
        if (previous === null) return;
        assert.ok(uploaded);
        assert.equal(previous, "2");
        assert.ok(!predicate(previous));
        dropId = "3";
        assert.ok(predicate(previous));
        checkedDropId = true;
      },
      evaluate: async () => [],
    };
    assert.equal((await driveDrop(frame, files, {}, { detail, pressImport: false })).outcome, "refused");
    assert.ok(checkedDropId, `checked the upload in detail mode ${detail}`);
  }
});

const priceChoice = { assetId: "example:asset", symbol: "EXPOW-PRICES.NS" };
const priceProfile = {
  displayCode: "EXPOW", name: "EXAMPLE POWER", notes: "", instrumentType: "EQUITY",
  quoteMode: "MARKET", quoteCcy: "INR", instrumentExchangeMic: "XNSE", metadata: { contractMultiplier: 1 },
};
function recordedPower(sql, ...params) {
  assert.match(sql, /FROM addon_storage/);
  assert.deepEqual(params, ["pms-importer", "isin:INE000Y01012"]);
  return [{ value: JSON.stringify({ symbol: "EXPOW", exchangeMic: "XNSE", quoteCcy: "INR", instrumentType: "EQUITY", assetId: priceChoice.assetId }) }];
}

test("realhost writes the Yahoo symbol with the edit sheet's asset profile request", async () => {
  const calls = [];
  const request = async (...args) => {
    calls.push(args);
    return { ...priceProfile, id: priceChoice.assetId, instrumentSymbol: "EXPOW" };
  };
  assert.deepEqual(await setYahooPriceSymbol(request, recordedPower, priceChoice.assetId, priceChoice), {});
  assert.deepEqual(calls, [
    ["GET", "/assets/profile?assetId=example%3Aasset"],
    ["PUT", "/assets/profile/example%3Aasset", {
      id: "example:asset", ...priceProfile,
      providerConfig: { preferred_provider: "YAHOO", overrides: { YAHOO: { type: "equity_symbol", symbol: "EXPOW-PRICES.NS" } } },
    }],
  ]);
});

test("realhost refuses a Yahoo edit that does not match the recorded EXPOW fixture", async () => {
  const noRequest = async () => assert.fail("the refused edit should not send any HTTP request");
  const wrongAsset = await setYahooPriceSymbol(noRequest, recordedPower, priceChoice.assetId, { ...priceChoice, assetId: "wrong:asset" });
  assert.match(wrongAsset.error, /different asset than the recorded EXPOW asset/);
  const wrongSymbol = await setYahooPriceSymbol(noRequest, recordedPower, priceChoice.assetId, { ...priceChoice, symbol: "EXOTHER.NS" });
  assert.match(wrongSymbol.error, /different Yahoo symbol/);
  const wrongBinding = await setYahooPriceSymbol(noRequest, recordedPower, "wrong:asset", priceChoice);
  assert.match(wrongBinding.error, /does not name the seeded fixture asset/);
  const request = async (method, url) => {
    assert.equal(method, "GET", "the mismatched profile must not be written");
    assert.equal(url, "/assets/profile?assetId=example%3Aasset");
    return { ...priceProfile, id: priceChoice.assetId, instrumentSymbol: "EXOTHER" };
  };
  const wrongProfile = await setYahooPriceSymbol(request, recordedPower, priceChoice.assetId, priceChoice);
  assert.match(wrongProfile.error, /profile does not match/);
});
