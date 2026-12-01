export interface ParsedUserAgent {
  browser: string;
  os: string;
  device: "desktop" | "mobile" | "tablet" | "bot" | "unknown";
}

const UNKNOWN: ParsedUserAgent = { browser: "Unknown", os: "Unknown", device: "unknown" };
const UA_CACHE_MAX = 2048;
const uaCache = new Map<string, ParsedUserAgent>();

export function parseUserAgent(ua: string | undefined | null): ParsedUserAgent {
  if (!ua) return UNKNOWN;
  const cached = uaCache.get(ua);
  if (cached) return cached;

  const s = ua.toLowerCase();
  let parsed: ParsedUserAgent;

  if (s.includes("bot") || s.includes("crawler") || s.includes("spider") || s.includes("slurp")) {
    parsed = { browser: "Bot/Crawler", os: "Unknown", device: "bot" };
  } else {
    const device =
      s.includes("ipad") || s.includes("tablet") || s.includes("kindle")
        ? "tablet"
        : s.includes("mobile") || s.includes("iphone") || s.includes("ipod") || s.includes("android")
          ? "mobile"
          : "desktop";

    let browser = "Unknown";
    if (s.includes("edg/") || s.includes("edge/")) browser = "Microsoft Edge";
    else if (s.includes("opr/") || s.includes("opera/")) browser = "Opera";
    else if (s.includes("chrome/") && !s.includes("chromium")) browser = "Google Chrome";
    else if (s.includes("firefox/")) browser = "Mozilla Firefox";
    else if (s.includes("safari/") && !s.includes("chrome")) browser = "Apple Safari";
    else if (s.includes("curl/") || s.includes("postmanruntime") || s.includes("httpie")) browser = "API Client";

    let os = "Unknown";
    if (s.includes("windows nt 10.0") || s.includes("windows nt 11.0")) os = "Windows 10/11";
    else if (s.includes("windows")) os = "Windows";
    else if (s.includes("iphone") || s.includes("ipad") || s.includes("ipod")) os = "iOS";
    else if (s.includes("mac os x")) os = "macOS";
    else if (s.includes("android")) os = "Android";
    else if (s.includes("linux")) os = "Linux";

    parsed = { browser, os, device };
  }

  if (uaCache.size >= UA_CACHE_MAX) {
    const oldest = uaCache.keys().next().value;
    if (oldest !== undefined) uaCache.delete(oldest);
  }
  uaCache.set(ua, parsed);
  return parsed;
}
