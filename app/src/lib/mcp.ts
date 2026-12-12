import { unstable_cache } from "next/cache";
import { getAxiomsConfig } from "./env";
import type { McpTraceEntry } from "./types";

export type ServerKey = "myregistry" | "axioms" | "simplycodes";

const MYREGISTRY_MCP_URL = "https://mcp.myregistry.com/mcp/v2";

interface CacheEntry {
  expiresAt: number;
  structured: Record<string, unknown>;
  text: string;
}

const sessionIds: Record<ServerKey, string | null> = {
  myregistry: null,
  axioms: null,
  simplycodes: null,
};

const responseCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
let rpcCounter = 1;

function nextId(): number {
  rpcCounter += 1;
  return rpcCounter;
}

function getEndpoint(server: ServerKey): { url: string; apiKey?: string } {
  const { apiKey, axiomsUrl, dealsUrl } = getAxiomsConfig();
  if (server === "myregistry") {
    return { url: MYREGISTRY_MCP_URL };
  }
  if (!apiKey) {
    throw new Error("Missing AXIOMS_API_KEY in environment or .env");
  }
  return {
    url: server === "axioms" ? axiomsUrl : dealsUrl,
    apiKey,
  };
}

function parseSseOrJson(
  raw: string,
  contentType: string,
  expectedId?: number
): Record<string, unknown> {
  if (!raw.trim()) return {};
  if (
    contentType.includes("text/event-stream") ||
    raw.trimStart().startsWith("event:") ||
    raw.trimStart().startsWith("data:")
  ) {
    const lines = raw.split(/\r?\n/);
    let lastJson: Record<string, unknown> = {};
    for (const line of lines) {
      if (line.startsWith("data:")) {
        const payload = line.slice(5).trim();
        if (payload) {
          try {
            const parsed = JSON.parse(payload) as Record<string, unknown>;
            if (expectedId !== undefined && parsed.id === expectedId) {
              return parsed;
            }
            lastJson = parsed;
          } catch {
            // ignore non-json SSE keepalives
          }
        }
      }
    }
    return lastJson;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

async function rawRpc(
  server: ServerKey,
  method: string,
  params?: Record<string, unknown>,
  isNotification = false
): Promise<Record<string, unknown>> {
  const { url, apiKey } = getEndpoint(server);

  const reqId = isNotification ? undefined : nextId();
  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    method,
  };
  if (reqId !== undefined) {
    body.id = reqId;
  }
  if (params !== undefined) {
    body.params = params;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": "GiftProof-KidsRegistry/0.1",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  if (sessionIds[server]) {
    headers["Mcp-Session-Id"] = sessionIds[server]!;
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    cache: "no-store",
    // Fail fast instead of hanging the page when an upstream MCP server stalls.
    signal: AbortSignal.timeout(method === "tools/call" ? 20000 : 10000),
  });

  const sid =
    res.headers.get("mcp-session-id") || res.headers.get("Mcp-Session-Id");
  if (sid) {
    sessionIds[server] = sid;
  }

  const raw = await res.text();
  if (res.status === 429) {
    const wait = Math.min(Number(res.headers.get("retry-after") || 5), 15);
    const err = new Error(`MCP ${server} rate_limited`) as Error & {
      retryAfter?: number;
    };
    err.retryAfter = wait;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`MCP ${server} HTTP ${res.status}: ${raw.slice(0, 300)}`);
  }

  const ctype = res.headers.get("content-type") || "";
  return parseSseOrJson(raw, ctype, reqId);
}

// One handshake per server, shared by every call that arrives while it is in flight.
// (A page load fires ~10 store checks at once; each used to run its own initialize.)
const initInFlight: Partial<Record<ServerKey, Promise<void>>> = {};
const initialized: Partial<Record<ServerKey, boolean>> = {};

async function ensureSession(server: ServerKey): Promise<void> {
  if (sessionIds[server] || initialized[server]) return;
  initInFlight[server] ??= (async () => {
    await rawRpc(server, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "giftproof_kids_registry", version: "0.1.0" },
    });
    try {
      await rawRpc(server, "notifications/initialized", undefined, true);
    } catch {
      // Some MCP servers return 202/204 with empty body; ignore notification errors
    }
    initialized[server] = true;
  })().finally(() => {
    delete initInFlight[server];
  });
  return initInFlight[server];
}

// Identical cached calls that overlap share one request, so a double click or a
// reopened panel cannot spend two promo lookups.
const callsInFlight = new Map<string, Promise<McpToolCallOutput>>();

export interface McpToolCallOutput {
  structured: Record<string, unknown>;
  text: string;
  trace: McpTraceEntry;
}

// Next caches the entire response, including the original live trace. Keep its
// ID on replay, but only count a call when this request produced that result.
export function cacheMcpResult<Args extends unknown[], T extends { trace: McpTraceEntry }>(
  load: (...args: Args) => Promise<T>,
  keyParts: string[],
  options: { revalidate: number }
) {
  return async (...args: Args) => {
    let fresh: T | undefined;
    const cached = unstable_cache(async (...params: Args) => {
      fresh = await load(...params);
      return fresh;
    }, keyParts, options);
    const result = await cached(...args);
    if (result === fresh) return result;
    return {
      ...result,
      trace: { ...result.trace, cached: true, promoCapImpact: false },
    };
  };
}

const PROMO_CAP_TOOLS = new Set([
  "get_merchant_codes",
  "verify_promo_code",
  "axioms_resolve_checkout",
]);

export async function callMcpTool(
  server: ServerKey,
  tool: string,
  args: Record<string, unknown>,
  options: { useCache?: boolean; forceRefresh?: boolean; retried?: boolean } = {}
): Promise<McpToolCallOutput> {
  if (!options.useCache || options.retried) return callMcpToolOnce(server, tool, args, options);
  const key = `${server}:${tool}:${JSON.stringify(args)}`;
  const pending = callsInFlight.get(key);
  if (pending) return pending;
  const run = callMcpToolOnce(server, tool, args, options).finally(() => callsInFlight.delete(key));
  callsInFlight.set(key, run);
  return run;
}

async function callMcpToolOnce(
  server: ServerKey,
  tool: string,
  args: Record<string, unknown>,
  options: { useCache?: boolean; forceRefresh?: boolean; retried?: boolean } = {}
): Promise<McpToolCallOutput> {
  const { url: endpoint } = getEndpoint(server);
  const cacheKey = `${server}:${tool}:${JSON.stringify(args)}`;
  const useCache = options.useCache ?? false;

  if (useCache && !options.forceRefresh) {
    const hit = responseCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return {
        structured: hit.structured,
        text: hit.text,
        trace: {
          id: crypto.randomUUID(),
          server,
          endpoint,
          tool,
          args,
          latencyMs: 1,
          timestamp: new Date().toISOString(),
          cached: true,
          status: String(
            hit.structured.verdict ||
              hit.structured.status ||
              hit.structured.refusal ||
              "ok"
          ),
          promoCapImpact: false,
        },
      };
    }
  }

  const started = Date.now();
  await ensureSession(server);

  let rpcRes: Record<string, unknown>;
  try {
    rpcRes = await rawRpc(server, "tools/call", { name: tool, arguments: args });
  } catch (err) {
    const typedErr = err as Error & { retryAfter?: number };
    if (typedErr.retryAfter) {
      if (options.retried) throw err; // second rate limit: surface it, no third call
      await new Promise((r) => setTimeout(r, typedErr.retryAfter! * 1000));
      return callMcpTool(server, tool, args, { ...options, retried: true });
    }
    // Retry once with a fresh session if the server expired our session id
    sessionIds[server] = null;
    initialized[server] = false;
    await ensureSession(server);
    rpcRes = await rawRpc(server, "tools/call", { name: tool, arguments: args });
  }

  // A JSON-RPC error arrives with HTTP 200; without this it rendered as an empty success.
  if (rpcRes.error) {
    const e = rpcRes.error as { message?: string };
    throw new Error(`MCP ${server} ${tool}: ${e.message || "rpc error"}`);
  }

  const latencyMs = Date.now() - started;
  const result = (rpcRes.result as Record<string, unknown> | undefined) ?? {};
  const contentArr =
    (result.content as Array<{ type?: string; text?: string }> | undefined) ?? [];
  const text = contentArr
    .map((c) => c.text || "")
    .filter(Boolean)
    .join("\n");

  let structured =
    (result.structuredContent as Record<string, unknown> | undefined) ?? {};
  if (Object.keys(structured).length === 0 && text.trim().startsWith("{")) {
    try {
      structured = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // plain text response
    }
  }

  // Handle MCP-level rate_limited (HTTP 200 with retry_after)
  const retryAfter =
    typeof structured.retry_after === "number" ? structured.retry_after : null;
  if (
    result.isError &&
    retryAfter &&
    !options.retried &&
    JSON.stringify(structured).includes("rate_limited")
  ) {
    const waitSec = Math.min(retryAfter, 15);
    await new Promise((r) => setTimeout(r, waitSec * 1000));
    return callMcpTool(server, tool, args, { ...options, retried: true });
  }

  if (useCache && Object.keys(structured).length > 0 && !result.isError) {
    responseCache.set(cacheKey, {
      expiresAt: Date.now() + CACHE_TTL_MS,
      structured,
      text,
    });
  }

  return {
    structured,
    text,
    trace: {
      id: crypto.randomUUID(),
      server,
      endpoint,
      tool,
      args,
      latencyMs,
      timestamp: new Date().toISOString(),
      cached: false,
      status: String(
        structured.verdict ||
          structured.status ||
          structured.refusal ||
          (result.isError ? "error" : "ok")
      ),
      promoCapImpact: PROMO_CAP_TOOLS.has(tool),
    },
  };
}

/**
 * Maps common kids/holiday gift terms to known Axioms Truth Graph category slugs
 * so free-text queries never accidentally miss a served shelf.
 */
export function inferKnownCategorySlug(text: string): string | undefined {
  const q = text
    .replace(/:\s*Clothing, Shoes & Jewelry.*$/i, "")
    .toLowerCase();
  if (
    /(clothing, shoes & jewelry|\b(socks?|crew \(\d|t-shirt|tee)\b)/.test(q) &&
    !/(running shoe|sneaker|jordan|fresh foam)/.test(q)
  ) {
    return undefined;
  }
  if (/\bmattress/.test(q)) return "mattresses";
  if (/\brunning shoe|fresh foam|\brunner\b|hoka|brooks|pegasus/.test(q)) {
    return "running-shoes";
  }
  // Axioms serves no "footwear" shelf (it answers shelf_not_served). Slides, sandals and boots
  // have no shelf at all; sneakers are filed by Axioms under running-shoes (alias "sneakers").
  if (/\b(slides?|slide-in|sandals?|adilette|boots?|loafers?)\b/.test(q)) {
    return undefined;
  }
  if (/sneaker|\bjordan\b|\bshoes?\b/.test(q)) {
    return "running-shoes";
  }
  if (
    /(serum|retinol|moisturi|cleanser|sunscreen|spf|body renewal|skincare|lotion|exfoli)/.test(
      q
    )
  ) {
    return "skincare-actives";
  }
  if (/(board game|card game|catan|ticket to ride|monopoly|chess|tabletop)/.test(q)) {
    return "board-games";
  }
  if (/(baby monitor|video monitor|nanit|owlet|infant optics)/.test(q)) {
    return "baby-monitors";
  }
  if (/(car seat|booster seat|uppababy mesa|graco|chicco keyfit)/.test(q)) {
    return "baby-car-seats";
  }
  if (/(stroller|bugaboo|uppababy|jogger stroller)/.test(q)) {
    return "strollers";
  }
  if (/(crib|bassinet|crib mattress|sleep sack|newton baby)/.test(q)) {
    return "cribs-sleep-products";
  }
  if (
    /(nintendo|switch|playstation|ps5|xbox|steam deck|gaming console|handheld)/.test(
      q
    )
  ) {
    return "gaming-consoles";
  }
  if (/(headphone|earbud|airpod|bose|sony wh)/.test(q)) {
    return "headphones";
  }
  if (/(tablet|ipad|fire hd|kindle fire)/.test(q)) {
    return "tablets";
  }
  if (/\biphone|galaxy s|pixel \d|smartphone(?! printer)/.test(q)) {
    return "phones";
  }
  // Axioms serves no generic "electronics" shelf (shelf_not_served); use the specific shelves it has.
  if (/\bprinter\b/.test(q)) return "printers";
  if (/\bcamera\b/.test(q)) return "cameras";
  if (/smartwatch|apple watch/.test(q)) return "smartwatches";
  if (/cookware|pots and pans|\bskillet\b/.test(q)) return "cookware";
  if (/stand(ing)?[ -]up desk|standing desk/.test(q)) return "standing-desks";
  if (/shoulder bag|handbag|\btote\b|\bwallet\b/.test(q)) return "bags-wallets";
  if (/earring|necklace|bracelet/.test(q)) return "jewelry";
  if (/\bhair (styling|clay|care|mask|oil)|shampoo|conditioner/.test(q)) {
    return "hair-care";
  }
  if (
    /(toy|lego|melissa|doug|wooden|kitchen set|playset|doll|plush|stem kit|blocks|fat brain|duplo|magnatiles|play-doh)/.test(
      q
    )
  ) {
    return "toys";
  }
  return undefined;
}
