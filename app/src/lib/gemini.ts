import { getEnv } from "./env";
import type { McpTraceEntry } from "./types";

type Task = "price" | "parse_wish";
type Candidate = {
  content?: { parts?: { text?: string; thought?: boolean }[] };
  groundingMetadata?: {
    groundingChunks?: { web?: { title?: string; uri?: string } }[];
    groundingSupports?: { segment?: { text?: string }; groundingChunkIndices?: number[] }[];
  };
};

function models(task: Task) {
  const list = task === "price"
    ? getEnv("GEMINI_PRICE_MODELS", "")
    : getEnv("GEMINI_WISH_MODELS", "gemini-3-flash-preview,gemini-3.1-flash-lite");
  return [...new Set(list.split(",").map(s => s.trim())
    .filter(s => /^gemini-[a-z0-9.-]+$/.test(s)))].slice(0, 2);
}

// A link anywhere in the response isn't enough. Require a citation on the
// actual amount and never forward unsupported prose as a price.
export function citedPrice(candidate: Candidate, text: string) {
  const metadata = candidate.groundingMetadata;
  for (const support of metadata?.groundingSupports ?? []) {
    const segment = support.segment?.text?.trim();
    if (!segment || !text.includes(segment)) continue;
    const amounts = segment.match(/\$\s*\d+(?:,\d{3})*(?:\.\d{2})?(?!\d|[.,]\d)/g);
    if (amounts?.length !== 1 || /estimate|approx|shipping|discount|coupon|\bsave\b/i.test(segment)) continue;
    const sources = new Map<string, string>();
    for (const index of support.groundingChunkIndices ?? []) {
      const web = metadata?.groundingChunks?.[index]?.web;
      if (web?.uri && URL.canParse(web.uri) && new URL(web.uri).protocol === "https:") {
        sources.set(web.uri, web.title || "Search source");
      }
    }
    if (sources.size) return {
      reportedPrice: amounts[0],
      sources: Array.from(sources, ([url, title]) => ({ url, title })).slice(0, 4),
    };
  }
}

// Process-local cooldowns keep repeated clicks from spending more requests.
// A Search limit must not disable ordinary wish parsing.
const pausedUntil = new Map<string, number>();

function retryMs(response: Response, body: { error?: { details?: { retryDelay?: string }[] } }) {
  const header = response.headers.get("retry-after");
  const delay = body.error?.details?.find(d => d.retryDelay)?.retryDelay;
  const seconds = Number(header || delay?.replace(/s$/, ""));
  if (seconds > 0) return seconds * 1000;
  return Math.max(60_000, (Date.parse(header || "") || 0) - Date.now());
}

export async function generate<T>(
  apiKey: string, task: Task, prompt: string,
  parse: (candidate: Candidate, text: string) => T | undefined
) {
  const traces: McpTraceEntry[] = [];
  const tool = task === "price" ? "google_search_live_price" : "parse_wish";
  function record(status: string, model?: string, started = Date.now()) {
    traces.push({
      id: crypto.randomUUID(), server: "gemini", endpoint: model || "local",
      tool, args: model ? { model } : {}, timestamp: new Date().toISOString(),
      cached: false, local: !model, latencyMs: Date.now() - started,
      status, promoCapImpact: false,
    });
  }

  const candidates = models(task);
  let reason = !apiKey || !candidates.length ? "not configured" : "model unavailable";
  if ((pausedUntil.get(task) ?? 0) > Date.now()) reason = "rate limited";
  else if (apiKey) {
    for (const model of candidates) {
      const modelKey = `${task}:${model}`;
      if ((pausedUntil.get(modelKey) ?? 0) > Date.now()) continue;
      const started = Date.now();
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST", cache: "no-store", redirect: "error",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              ...(task === "price" ? { tools: [{ google_search: {} }] } : {}),
            }),
            signal: AbortSignal.timeout(15000),
          }
        );
        const body = await response.json().catch(() => ({}));
        if (response.ok) {
          const candidate: Candidate = body?.candidates?.[0] ?? {};
          const text = candidate.content?.parts?.filter(p => !p.thought)
            .map(p => p.text ?? "").join("").trim() ?? "";
          const value = parse(candidate, text);
          if (value !== undefined) {
            record(model === candidates[0] ? "success" : "fallback success", model, started);
            return { value, modelUsed: model, traces };
          }
          reason = task === "price" ? "no cited price" : "invalid wish";
        } else if (response.status === 429) {
          reason = "rate limited";
          pausedUntil.set(task, Date.now() + retryMs(response, body ?? {}));
        } else if (response.status === 404 || response.status === 410) {
          reason = "model unavailable";
          pausedUntil.set(modelKey, Date.now() + 10 * 60_000);
          record("failed · model unavailable", model, started);
          continue;
        } else if ([401, 403].includes(response.status) || body?.error?.details?.[0]?.reason === "API_KEY_INVALID") {
          reason = "access denied";
        } else {
          reason = `HTTP ${response.status}`;
        }
      } catch (error) {
        reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request failed";
      }
      record(`failed · ${reason}`, model, started);
      break;
    }
  }
  record(`fallback · ${reason}`);
  return { traces, reason };
}
