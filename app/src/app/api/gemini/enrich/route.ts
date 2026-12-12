import { NextResponse } from "next/server";
import { getAxiomsConfig } from "@/lib/env";
import { inferKnownCategorySlug } from "@/lib/mcp";
import type { LivePriceResult, McpTraceEntry } from "@/lib/types";

export const maxDuration = 60;

const GEMINI_MODELS = [
  "gemini-4-neon",
  "gemini-4-neon-preview",
  "gemini-3.8-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.5-flash",
] as const;

function extractDomainFromText(text: string): string | null {
  const urlMatch = text.match(/https?:\/\/([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
  if (urlMatch) {
    return urlMatch[1].replace(/^www\./, "").toLowerCase();
  }
  const bareDomain = text.match(/\b([a-zA-Z0-9-]+\.(?:com|org|net|co|io))\b/i);
  if (bareDomain) {
    return bareDomain[1].replace(/^www\./, "").toLowerCase();
  }
  return null;
}

const KNOWN_BRAND_DOMAINS: Array<[RegExp, string, string]> = [
  [/yoto/i, "us.yotoplay.com", "Yoto"],
  [/melissa\s*&?\s*doug/i, "melissaanddoug.com", "Melissa & Doug"],
  [/fat\s*brain/i, "fatbraintoys.com", "Fat Brain Toys"],
  [/babylist/i, "babylist.com", "Babylist"],
  [/carter'?s/i, "carters.com", "Carter's"],
  [/lego/i, "lego.com", "LEGO"],
  [/lovevery/i, "lovevery.com", "Lovevery"],
  [/kiwico/i, "kiwico.com", "KiwiCo"],
  [/target/i, "target.com", "Target"],
  [/best\s*buy/i, "bestbuy.com", "Best Buy"],
  [/gamestop/i, "gamestop.com", "GameStop"],
  [/sephora/i, "sephora.com", "Sephora"],
  [/ulta/i, "ulta.com", "Ulta Beauty"],
  [/dsw/i, "dsw.com", "DSW"],
  [/casper/i, "casper.com", "Casper"],
  [/bose/i, "bose.com", "Bose"],
  [/nike/i, "nike.com", "Nike"],
  [/pottery\s*barn\s*kids/i, "potterybarnkids.com", "Pottery Barn Kids"],
];

function localParseWish(raw: string, childName?: string, ageGroup?: string) {
  const domain = extractDomainFromText(raw);
  let merchant = domain || "";
  let merchantDisplay = domain || "";

  if (!merchant) {
    for (const [re, dom, name] of KNOWN_BRAND_DOMAINS) {
      if (re.test(raw)) {
        merchant = dom;
        merchantDisplay = name;
        break;
      }
    }
  } else {
    const matched = KNOWN_BRAND_DOMAINS.find(([, dom]) => dom === merchant);
    merchantDisplay = matched
      ? matched[2]
      : merchant.split(".")[0].replace(/^\w/, (c) => c.toUpperCase());
  }

  if (!merchant) {
    merchant = "target.com";
    merchantDisplay = "Target";
  }

  const priceMatch = raw.match(/\$\s*(\d{1,4})/);
  const estimatedPrice = priceMatch ? Number(priceMatch[1]) : 45;

  const cleanedTitle = raw
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\b[a-zA-Z0-9-]+\.(?:com|org|net|co|io)\b/gi, "")
    .replace(/\$\s*\d+/g, "")
    .replace(/\bat\b\s*$/i, "")
    .trim();

  const title = cleanedTitle || `${merchantDisplay} Holiday Gift`;
  const categorySlug = inferKnownCategorySlug(raw);

  return {
    childName: childName?.trim() || "Holiday Wish",
    ageGroup: ageGroup?.trim() || "Kid",
    title,
    merchant,
    merchantDisplay,
    categorySlug,
    topicQuery: title,
    consultQuestion: `durability, real value vs marketing hype, and gifting trade-offs for ${title}`,
    estimatedPrice,
    wishNote: `Added live from donor/registry intake: "${raw.slice(0, 140)}"`,
    tag: categorySlug ? categorySlug.replace(/-/g, " ") : "Custom Wish",
  };
}

let cachedDiscoveredModels: { expiresAt: number; models: string[] } | null = null;

async function discoverAvailableModels(apiKey: string): Promise<string[]> {
  if (cachedDiscoveredModels && cachedDiscoveredModels.expiresAt > Date.now()) {
    return cachedDiscoveredModels.models;
  }
  try {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models",
      {
        headers: { "x-goog-api-key": apiKey },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const names = (data.models ?? [])
      .filter((m) =>
        (m.supportedGenerationMethods ?? []).includes("generateContent")
      )
      .map((m) => (m.name || "").replace(/^models\//, ""))
      .filter(Boolean);
    // Prioritize neon first, then gemini-4/3/2.5 flash models
    const sorted = names.sort((a, b) => {
      const score = (n: string) =>
        n.includes("neon")
          ? 0
          : n.includes("gemini-4")
          ? 1
          : n.includes("gemini-3")
          ? 2
          : n.includes("flash")
          ? 3
          : 4;
      return score(a) - score(b);
    });
    cachedDiscoveredModels = { expiresAt: Date.now() + 10 * 60 * 1000, models: sorted };
    return sorted;
  } catch {
    return [];
  }
}

async function callGeminiWithFallback(
  apiKey: string,
  prompt: string,
  useSearch: boolean
): Promise<{
  ok: boolean;
  modelUsed?: string;
  json?: Record<string, unknown>;
  errorText?: string;
}> {
  const attempts: string[] = [];
  const discovered = await discoverAvailableModels(apiKey);
  const candidateModels = Array.from(
    new Set([
      ...discovered.filter((m) => /neon|flash/i.test(m)).slice(0, 4),
      ...GEMINI_MODELS,
    ])
  );

  for (const model of candidateModels) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const payload: Record<string, unknown> = {
      contents: [{ parts: [{ text: prompt }] }],
    };
    if (useSearch) {
      payload.tools = [{ google_search: {} }];
    }
    if (model.includes("neon")) {
      payload.generationConfig = {
        thinkingConfig: { thinkingLevel: "LOW" },
      };
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        const json = (await res.json()) as Record<string, unknown>;
        return { ok: true, modelUsed: model, json };
      }
      const errBody = await res.text();
      attempts.push(`${model}:${res.status}`);

      if (model.includes("neon") && res.status === 400 && payload.generationConfig) {
        delete payload.generationConfig;
        const retryRes = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
          cache: "no-store",
          signal: AbortSignal.timeout(15000),
        });
        if (retryRes.ok) {
          const json = (await retryRes.json()) as Record<string, unknown>;
          return { ok: true, modelUsed: model, json };
        }
        attempts.push(`${model}-retry:${retryRes.status}`);
      }

      // If quota exceeded (429) on Google Search grounding, try next model
      if (attempts.length >= 6) {
        return {
          ok: false,
          errorText: `Models tried [${attempts.join(", ")}] — last error: ${errBody.slice(0, 220)}`,
        };
      }
    } catch (e) {
      attempts.push(
        `${model}:${e instanceof Error ? e.message.slice(0, 40) : "err"}`
      );
    }
  }
  return {
    ok: false,
    errorText: `No available Gemini model succeeded [${attempts.join(", ")}]. Check billing/quota on your GEMINI_API_KEY in Google AI Studio.`,
  };
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      mode?: "price" | "parse_wish";
      title?: string;
      merchant?: string;
      rawInput?: string;
      childName?: string;
      ageGroup?: string;
    };

    const { geminiApiKey } = getAxiomsConfig();
    const mode = body.mode || "price";

    if (mode === "parse_wish") {
      const rawInput = (body.rawInput || "").trim();
      if (!rawInput) {
        return NextResponse.json({ error: "rawInput is required" }, { status: 400 });
      }
      const fallback = localParseWish(rawInput, body.childName, body.ageGroup);

      if (!geminiApiKey) {
        return NextResponse.json({ item: fallback });
      }

      const parsePrompt = `Parse this holiday kid's gift wish or URL into strict JSON (no markdown fences):
Input: "${rawInput}"
Return ONLY valid JSON with keys:
- "title": clean product name
- "merchant": exact US storefront domain (e.g. "melissaanddoug.com", "dsw.com", "target.com", "us.yotoplay.com", "bestbuy.com", "gamestop.com", "lego.com")
- "merchantDisplay": human store name
- "estimatedPrice": integer US dollar estimate
- "ageGroup": e.g. "Age 6" or "Kid"
- "consultQuestion": 1 short sentence of what to verify before buying this gift`;

      const res = await callGeminiWithFallback(geminiApiKey, parsePrompt, false);
      if (res.ok && res.json) {
        try {
          const candidates =
            (res.json.candidates as Array<Record<string, unknown>> | undefined) ?? [];
          const parts =
            ((candidates[0]?.content as { parts?: Array<{ text?: string }> } | undefined)
              ?.parts ?? []);
          const rawText = parts.map((p) => p.text || "").join("").trim();
          const jsonMatch = rawText.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
            const title = String(parsed.title || fallback.title);
            const merchant = String(parsed.merchant || fallback.merchant)
              .replace(/^https?:\/\//, "")
              .replace(/^www\./, "")
              .split("/")[0]
              .toLowerCase();
            const categorySlug = inferKnownCategorySlug(title) || fallback.categorySlug;
            return NextResponse.json({
              item: {
                ...fallback,
                title,
                merchant,
                merchantDisplay: String(
                  parsed.merchantDisplay || fallback.merchantDisplay
                ),
                estimatedPrice:
                  Number(parsed.estimatedPrice) || fallback.estimatedPrice,
                ageGroup:
                  body.ageGroup?.trim() ||
                  String(parsed.ageGroup || fallback.ageGroup),
                categorySlug,
                topicQuery: title,
                consultQuestion: String(
                  parsed.consultQuestion || fallback.consultQuestion
                ),
                tag: categorySlug
                  ? categorySlug.replace(/-/g, " ")
                  : fallback.tag,
              },
              modelUsed: res.modelUsed,
            });
          }
        } catch {
          // fall back cleanly to local parser
        }
      }

      return NextResponse.json({ item: fallback });
    }

    // Live price check via Gemini 4 Neon (or best available model) + Google Search grounding
    const title = (body.title || "").trim();
    const merchant = (body.merchant || "").trim();
    if (!title) {
      return NextResponse.json({ error: "title is required" }, { status: 400 });
    }

    if (!geminiApiKey) {
      const data: LivePriceResult = {
        available: false,
        notice:
          "Live web price search needs GEMINI_API_KEY in environment variables (Axioms Truth Graph & SimplyCodes MCP calls do not include live SKU prices).",
      };
      return NextResponse.json({ data });
    }

    const started = Date.now();
    const prompt = `Search the live web for the current December 2026 US retail price of "${title}" (primary store: ${
      merchant || "major US retailers"
    }).
Respond concisely in 3 short sentences:
1) Live price right now at ${merchant || "the primary store"} and 1-2 competing US retailers (with exact dollar prices found).
2) Holiday return window or gift-receipt tip for donors buying this store.
3) Never invent promo codes or fake discounts—only report observed retail prices.`;

    const gemRes = await callGeminiWithFallback(geminiApiKey, prompt, true);
    const latencyMs = Date.now() - started;

    if (!gemRes.ok || !gemRes.json) {
      return NextResponse.json({
        data: {
          available: false,
          notice: `Live price lookup unavailable — ${gemRes.errorText || "Gemini API error"}`,
        } as LivePriceResult,
      });
    }

    const json = gemRes.json;
    const candidates =
      (json.candidates as Array<Record<string, unknown>> | undefined) ?? [];
    const first = candidates[0] ?? {};
    const content =
      (first.content as { parts?: Array<{ text?: string }> } | undefined) ?? {};
    const summary = (content.parts ?? [])
      .map((p) => p.text || "")
      .join(" ")
      .trim();

    const gm =
      (first.groundingMetadata as Record<string, unknown> | undefined) ?? {};
    const chunks =
      (gm.groundingChunks as
        | Array<{ web?: { title?: string; uri?: string } }>
        | undefined) ?? [];
    const sources = chunks
      .map((c) => ({
        title: c.web?.title || "Retail Source",
        url: c.web?.uri || "",
      }))
      .filter((s) => s.url)
      .slice(0, 4);

    const priceHit = summary.match(/\$\s?\d{1,4}(?:\.\d{2})?/);

    const data: LivePriceResult = {
      available: true,
      modelUsed: gemRes.modelUsed,
      summary: summary || "No live price summary returned.",
      estimatedPrice: priceHit ? priceHit[0] : undefined,
      sources,
    };

    const trace: McpTraceEntry = {
      id: crypto.randomUUID(),
      server: "gemini",
      endpoint: `${gemRes.modelUsed} + google_search`,
      tool: "google_search_live_price",
      args: { title, merchant, model: gemRes.modelUsed },
      latencyMs,
      timestamp: new Date().toISOString(),
      cached: false,
      status: "ok",
      promoCapImpact: false,
    };

    return NextResponse.json({ data, trace });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
