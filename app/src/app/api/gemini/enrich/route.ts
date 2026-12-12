import { NextResponse } from "next/server";
import { getAxiomsConfig } from "@/lib/env";
import { inferKnownCategorySlug } from "@/lib/mcp";
import { citedPrice, generate } from "@/lib/gemini";

export const maxDuration = 60;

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

      const parsePrompt = `Parse this holiday kid's gift wish or URL into strict JSON (no markdown fences):
Input: "${rawInput}"
Return ONLY valid JSON with keys:
- "title": clean product name
- "merchant": exact US storefront domain (e.g. "melissaanddoug.com", "dsw.com", "target.com", "us.yotoplay.com", "bestbuy.com", "gamestop.com", "lego.com")
- "merchantDisplay": human store name
- "estimatedPrice": integer US dollar estimate
- "ageGroup": e.g. "Age 6" or "Kid"
- "consultQuestion": 1 short sentence of what to verify before buying this gift`;

      const result = await generate(geminiApiKey, "parse_wish", parsePrompt, (_, text) => {
        try {
          const parsed = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "null");
          if (typeof parsed?.title === "string" && parsed.title.trim()) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Invalid model output uses the local parser.
        }
      });
      if (!result.value) {
        return NextResponse.json({
          item: { ...fallback, priceSourceLabel: "Wish estimate" }, traces: result.traces,
        });
      }
      const parsed = result.value;
      const title = String(parsed.title || fallback.title);
      const merchant = String(parsed.merchant || fallback.merchant)
        .replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .split("/")[0]
        .toLowerCase();
      const categorySlug = inferKnownCategorySlug(title) || fallback.categorySlug;
      return NextResponse.json({
        traces: result.traces, modelUsed: result.modelUsed,
        item: {
          ...fallback,
          priceSourceLabel: "Wish estimate",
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
      });
    }

    const title = (body.title || "").trim();
    const merchant = (body.merchant || "").trim();
    if (!title) {
      return NextResponse.json({ error: "title is required" }, { status: 400 });
    }

    const prompt = `Search for the current US retail price on ${new Date().toISOString().slice(0, 10)}
for this product: ${JSON.stringify({ title, merchant })}.
Return one sentence with the exact item, store and listed USD price with a supporting source.
Exclude shipping and discounts. If unavailable, say so. Never estimate.`;
    const result = await generate(geminiApiKey, "price", prompt, citedPrice);
    if (result.value) {
      return NextResponse.json({
        data: { available: true, modelUsed: result.modelUsed, ...result.value },
        traces: result.traces,
      });
    }
    const notice = result.reason === "rate limited"
      ? "The search limit was reached. Try again later or check the store directly."
      : result.reason === "no cited price"
        ? "Search found no price with a supporting source. Check the store directly."
        : "Live price verification is unavailable. Check the store directly before buying.";
    return NextResponse.json({ data: { available: false, notice }, traces: result.traces });
  } catch {
    return NextResponse.json({ error: "Could not process this request." }, { status: 500 });
  }
}
