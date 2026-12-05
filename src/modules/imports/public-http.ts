import { lookup } from "node:dns/promises";
import { Agent, get } from "node:https";
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { BlockList, isIPv4, Socket } from "node:net";
import type { LookupFunction } from "node:net";
import { ImportIssue } from "./policy.js";

const forbiddenIpv4 = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) forbiddenIpv4.addSubnet(prefix, bits, "ipv4");

export function permittedHttps(url: URL, hosts: ReadonlySet<string>): boolean {
  return url.protocol === "https:" && !url.username && !url.password &&
    !url.port && !url.hash && hosts.has(url.hostname);
}

export type ImportRequest = (url: URL, hosts: ReadonlySet<string>, signal: AbortSignal, headers?: Record<string, string>) =>
  Promise<IncomingMessage>;

export function selectPublicIpv4(addresses: readonly { address: string }[]): string {
  const address = addresses[0]?.address;
  if (!address || addresses.some(record => !isIPv4(record.address) ||
    forbiddenIpv4.check(record.address, "ipv4"))) {
    throw new ImportIssue("remote_destination_rejected");
  }
  return address;
}

function proxyEndpoint(value: string): URL {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && url.hostname && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash) return url;
  } catch { /* Configuration values are never returned in diagnostics. */ }
  throw new ImportIssue("import_proxy_invalid");
}

async function connectProxy(endpoint: URL, host: string, signal: AbortSignal): Promise<Duplex> {
  const authority = `${host}:443`;
  return new Promise((resolve, reject) => {
    const req = request(endpoint, {
      method: "CONNECT", path: authority, headers: { Host: authority }, agent: false, signal,
    });
    req.once("connect", (response, socket, head) => {
      if (socket instanceof Socket) socket.setTimeout(0);
      if (response.statusCode === 200 && !head.length) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(response.statusCode === 403
          ? new ImportIssue("remote_destination_rejected")
          : new ImportIssue("remote_unreachable", true));
      }
    });
    req.once("response", response => {
      response.destroy();
      reject(new ImportIssue("remote_unreachable", true));
    });
    req.once("error", () => reject(new ImportIssue("remote_unreachable", true)));
    req.setTimeout(10_000, () => req.destroy());
    req.end();
  });
}

export async function requestPublic(url: URL, hosts: ReadonlySet<string>, signal: AbortSignal, headers?: Record<string, string>) {
  if (!permittedHttps(url, hosts)) throw new ImportIssue("remote_destination_rejected");
  const proxy = process.env.FACADE_IMPORT_HTTPS_PROXY;
  let agent: Agent | false = false;
  let directLookup: LookupFunction | undefined;
  if (proxy) {
    // The allowlisted proxy resolves and pins the public address. TLS stays end to end.
    const socket = await connectProxy(proxyEndpoint(proxy), url.hostname, signal);
    if (signal.aborted) {
      socket.destroy();
      throw signal.reason;
    }
    const tunnelAgent = new Agent({ keepAlive: false });
    tunnelAgent.createConnection = () => tlsConnect({
      socket, servername: url.hostname, rejectUnauthorized: true,
    });
    agent = tunnelAgent;
  } else {
    let addresses;
    try { addresses = await lookup(url.hostname, { family: 4, all: true }); }
    catch { throw new ImportIssue("remote_unreachable", true); }
    signal.throwIfAborted();
    const address = selectPublicIpv4(addresses);
    directLookup = (_hostname, _options, callback) => callback(null, address, 4);
  }

  const cleanup = () => agent && agent.destroy();
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(url, {
      agent, signal,
      ...(directLookup ? { family: 4, lookup: directLookup } : {}),
      headers: { ...headers, "Accept-Encoding": "identity" },
    }, response => {
      response.once("close", cleanup);
      resolve(response);
    });
    req.setTimeout(30_000, () => req.destroy());
    req.on("error", () => {
      cleanup();
      reject(new ImportIssue("remote_unreachable", true));
    });
  });
}

export async function readJson(response: IncomingMessage): Promise<unknown> {
  const buffers: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 1024 ** 2) throw new ImportIssue("remote_metadata_limit");
      buffers.push(bytes);
    }
  } catch (error) {
    if (error instanceof ImportIssue) throw error;
    throw new ImportIssue("remote_transfer_interrupted", true);
  }
  try { return JSON.parse(Buffer.concat(buffers).toString("utf8")) as unknown; }
  catch { return null; }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ImportIssue("remote_metadata_invalid");
  }
  return value as Record<string, unknown>;
}
