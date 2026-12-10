import { createServer, connect, isIPv4 } from "node:net";
import { request } from "node:http";
import { rm } from "node:fs/promises";
import { DEFAULT_IMAGE, clearedProxyArgs, containerCleanup } from "./safety.mjs";

export function proofEnv(env, worker = false) {
  const keys = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "PLAYWRIGHT_BROWSERS_PATH"];
  if (worker) keys.push("PMS_SPIKE_PORT", "PMS_PROOF_OFFLINE_ONLY", "PMS_PROOF_DEBUG_CONSOLE");
  return Object.fromEntries(keys.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
}

export function privateContainerArgs({ nonce, network, logsDir, secret, uid, gid }) {
  return [
    "create", "--rm", "--name", `pms-realhost-${nonce}`, "--label", `pms-realhost=${nonce}`,
    "--user", `${uid}:${gid}`, "--memory", "2g", "--memory-swap", "2g",
    "--network", network, "--dns", "127.0.0.1", "--sysctl", "net.ipv6.conf.all.disable_ipv6=1",
    "--log-driver", "none",
    "--tmpfs", `/data:rw,nosuid,nodev,uid=${uid},gid=${gid},mode=0700`,
    "-e", "WF_LISTEN_ADDR=0.0.0.0:8088", "-e", "WF_AUTH_REQUIRED=false", "-e", `WF_LOGS_DIR=${logsDir}`,
    "-e", `WF_SECRET_KEY=${secret}`, ...clearedProxyArgs(), DEFAULT_IMAGE,
  ];
}

export function checkPrivateContainer(container, image, network, inspectedNetwork) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image) || container?.Image !== image) throw new Error("image");
  if (container?.HostConfig?.LogConfig?.Type !== "none" || !container.HostConfig.Tmpfs?.["/data"] || container.HostConfig.Privileged !== false
    || Object.keys(container.HostConfig.PortBindings ?? {}).length) throw new Error("container-isolation");
  if (inspectedNetwork?.Internal !== true || inspectedNetwork.Driver !== "bridge" || inspectedNetwork.EnableIPv6 !== false
    || container.HostConfig?.NetworkMode !== network
    || Object.keys(container.NetworkSettings?.Networks ?? {}).join() !== network
    || container.NetworkSettings.Networks[network]?.NetworkID !== inspectedNetwork.Id
    || !isIPv4(container.NetworkSettings.Networks[network]?.IPAddress)) throw new Error("network");
  return container.NetworkSettings.Networks[network].IPAddress;
}

export function requireRootfulLinuxDocker(readInfo, platform = process.platform) {
  try {
    if (platform !== "linux") throw new Error();
    const info = JSON.parse(readInfo());
    if (info?.OSType !== "linux" || !info.OperatingSystem || !Array.isArray(info.SecurityOptions)
      || /docker desktop|docker-desktop/i.test(info.OperatingSystem)
      || /docker-desktop/i.test(info.Name ?? "")
      || info.SecurityOptions.some((option) => /rootless/i.test(option))) throw new Error();
  } catch {
    throw new Error("docker-platform");
  }
}

export function requireProofBridge(address, networkId, readRoute) {
  try {
    if (!isIPv4(address) || !/^[0-9a-f]{64}$/.test(networkId)) throw new Error();
    const routes = JSON.parse(readRoute(["-j", "-4", "route", "get", address]));
    if (!Array.isArray(routes)) throw new Error();
    const route = routes[0];
    if (routes.length !== 1 || route?.dst !== address || route.dev !== `br-${networkId.slice(0, 12)}`
      || route.gateway || route.type && route.type !== "unicast") throw new Error();
  } catch {
    throw new Error("network-route");
  }
}

export function privateHandshake(first) {
  return first[0] === 5 ? Buffer.from([5, 255]) : undefined;
}

export async function forwardPrivate(port, address, checkRoute, { listen = createServer, dial = connect } = {}) {
  const sockets = new Set();
  let closing;
  let routeFailed = false;
  const server = listen((client) => {
    if (closing) {
      client.destroy();
      return;
    }
    client.on("error", () => client.destroy());
    // The browser's deny proxy sends a SOCKS5 greeting here. Never forward it to the server.
    client.once("data", (first) => {
      const rejected = privateHandshake(first);
      if (rejected) {
        client.end(rejected);
        return;
      }
      client.pause();
      client.unshift(first);
      attach(client);
      client.resume();
    });
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
  });
  function attach(client) {
    if (closing) return;
    try {
      checkRoute();
    } catch {
      routeFailed = true;
      void stop();
      return;
    }
    const upstream = dial({ host: address, port: 8088 });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => { client.destroy(); upstream.destroy(); });
    }
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  function stop() {
    closing ??= new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    return closing;
  }
  const check = () => {
    if (routeFailed) throw new Error("network-route");
  };
  return {
    stop, check,
    close: async () => {
      try { await bounded(stop(), 5_000, "cleanup"); }
      finally { check(); }
    },
  };
}

export function dockerDeadline() {
  return { timeout: 30_000, killSignal: "SIGKILL" };
}

export function privateNetworkArgs(network) {
  return ["network", "create", "--driver", "bridge", "--internal", network];
}

export function privateCleanup(docker, host, nonce) {
  const cleanup = containerCleanup({
    host,
    remove: (id) => {
      const removed = docker(["rm", "--force", id]);
      if (removed.ok) return removed;
      const found = docker(["ps", "--all", "--quiet", "--no-trunc", "--filter", `id=${id}`]);
      return found.ok && !found.stdout.trim() ? { ok: true } : removed;
    },
    find: (label) => {
      const found = docker(["ps", "--all", "--quiet", "--no-trunc", "--filter", `label=${label}`]);
      if (!found.ok) throw new Error("cleanup");
      return found.stdout.split("\n").filter(Boolean);
    },
  }, () => {});
  cleanup.watch(`pms-realhost=${nonce}`);
  return cleanup;
}

export function privateBrowserArgs(port) {
  // The proof endpoint is the only bypass. It doesn't speak SOCKS, so other destinations fail there.
  return [
    "--disable-crash-reporter", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--proxy-server=socks5://127.0.0.1:${port}`, `--proxy-bypass-list=<-loopback>;127.0.0.1:${port}`,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ];
}

export function privateRoute(base, url, method, seeded, isins = new Set()) {
  const target = new URL(url);
  if (!/^https?:$/.test(target.protocol) || target.origin !== base) return { action: "abort" };
  const tradedIsin = [...target.searchParams.values()].some((v) => isins.has(v));
  if (method === "GET" && (tradedIsin || target.pathname === "/api/v1/market-data/search")) {
    const symbol = target.searchParams.get("query") ?? target.searchParams.get("q") ?? target.searchParams.get("symbol");
    const id = Object.hasOwn(seeded, symbol) ? seeded[symbol] : undefined;
    const name = `MADE-UP ${symbol}`;
    return { action: "fulfill", json: id ? [{
      symbol: `${symbol}.NS`, canonicalSymbol: symbol, canonicalExchangeMic: "XNSE", exchangeMic: "XNSE",
      exchange: "NSE", exchangeName: "NSE", currency: "INR", quoteType: "EQUITY", quoteMode: "MARKET",
      isExisting: true, existingAssetId: id, longName: name, shortName: name, score: 100,
    }] : [] };
  }
  return { action: "continue" };
}

export function checkServerIdentity(info, logsDir) {
  if (info?.logsDir !== logsDir) throw new Error("server-identity");
}

export async function requestPrivate(port, method, path, body, signal, send = request) {
  if (!path.startsWith("/api/v1/")) throw new Error("http");
  try {
    return await new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = send({
        hostname: "127.0.0.1", port, path, method, signal, agent: false,
        headers: { "content-type": "application/json", ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }) },
      }, (res) => {
        res.on("error", reject);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error("http"));
          return;
        }
        if (path === "/api/v1/healthz") {
          res.once("end", () => resolve(undefined));
          res.resume();
          return;
        }
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > 64 * 1024 * 1024) req.destroy(new Error("http"));
        });
        res.on("end", () => {
          try { resolve(text ? JSON.parse(text) : undefined); } catch { reject(new Error("http")); }
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
  } catch {
    throw new Error("http");
  }
}

export async function finishPrivateServer(cleanup, closeForward, removeNetwork, closeBrowser) {
  let removed;
  try {
    await closeForward?.();
  } finally {
    removed = cleanup.run();
    const networkRemoved = removeNetwork();
    try {
      await bounded(closeBrowser(), 10_000, "browser-close");
    } catch {
      throw new Error("browser-close");
    }
    if (!networkRemoved) throw new Error("cleanup");
  }
  if (!removed.ok) throw new Error("cleanup");
  return removed.ok;
}

export async function removeScratch(path, remove = rm) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await remove(path, { recursive: true, force: true });
      return true;
    } catch {}
  }
  return false;
}

export function bounded(promise, ms, code) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(code)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
