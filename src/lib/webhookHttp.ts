import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { httpError } from "./http";

const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 5_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const blockedAddresses = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedAddresses.addSubnet(net, prefix, "ipv4");

for (const [net, prefix] of [
  ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 32], ["2001:2::", 48], ["2001:10::", 28],
  ["2001:20::", 28], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["ff00::", 8],
] as const) blockedAddresses.addSubnet(net, prefix, "ipv6");

const normalizeHost = (h: string) => (h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h).replace(/\.$/, "");

export function assertPublicAddress(address: string): void {
  const family = isIP(address);
  if (family === 0) throw httpError(400, "Webhook hostname did not resolve to a valid IP address");
  if (blockedAddresses.check(address, family === 4 ? "ipv4" : "ipv6")) {
    throw httpError(400, "Webhook URLs cannot target private or reserved networks");
  }
}

function parseWebhookUrl(rawUrl: string, base?: URL): URL {
  let url: URL;
  try { url = base ? new URL(rawUrl, base) : new URL(rawUrl); } catch { throw httpError(400, "Webhook URL is invalid"); }
  if (url.protocol !== "https:") throw httpError(400, "Webhook URL must use HTTPS");
  if (url.username || url.password) throw httpError(400, "Webhook URL cannot contain credentials");
  return url;
}

export async function assertSafeWebhookUrl(rawUrl: string): Promise<URL> {
  const url = parseWebhookUrl(rawUrl);
  const host = normalizeHost(url.hostname);
  if (isIP(host) !== 0) {
    assertPublicAddress(host);
    return url;
  }
  let addresses: LookupAddress[];
  try { addresses = await lookup(host, { all: true, verbatim: true }); }
  catch { throw httpError(400, "Webhook hostname could not be resolved"); }
  if (addresses.length === 0) throw httpError(400, "Webhook hostname did not resolve to an address");
  for (const { address } of addresses) assertPublicAddress(address);
  return url;
}

const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookup(normalizeHost(hostname), { all: true, verbatim: true })
    .then((addresses) => {
      if (addresses.length === 0) {
        callback(Object.assign(new Error("Webhook hostname did not resolve"), { code: "ENOTFOUND" }), "", 4);
        return;
      }
      for (const { address } of addresses) assertPublicAddress(address);
      if (typeof options === "object" && options?.all) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    })
    .catch((err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), "", 4));
};

function postOnce(url: URL, body: string, headers: Record<string, string>): Promise<{ status: number; location?: string }> {
  const host = normalizeHost(url.hostname);
  if (isIP(host) !== 0) assertPublicAddress(host);

  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; location?: string }>();
  const req = request(
    url,
    { method: "POST", headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) }, lookup: safeLookup, timeout: REQUEST_TIMEOUT_MS },
    (res) => {
      res.resume();
      res.once("end", () => resolve({ status: res.statusCode ?? 500, location: typeof res.headers.location === "string" ? res.headers.location : undefined }));
    }
  );
  req.once("timeout", () => req.destroy(new Error("Webhook request timed out")));
  req.once("error", reject);
  req.end(body);
  return promise;
}

export async function postWebhook(rawUrl: string, body: string, headers: Record<string, string>): Promise<number> {
  let url = parseWebhookUrl(rawUrl);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await postOnce(url, body, headers);
    if (!REDIRECT_STATUSES.has(response.status)) return response.status;
    if (!response.location || redirects === MAX_REDIRECTS) {
      throw new Error("Webhook redirected too many times or omitted a Location header");
    }
    url = parseWebhookUrl(response.location, url);
  }
  throw new Error("Webhook redirected too many times");
}
