import { NextResponse } from "next/server";
import { cacheMcpResult, callMcpTool } from "@/lib/mcp";
import type { CheckoutResolveData, SimplyCodesOffer } from "@/lib/types";

export const maxDuration = 60;

const CHECKOUT_TTL_SECONDS = 12 * 60 * 60; // 12 hours — protects Explorer 50/day promo-code quota

function isQuotaError(msg: string): boolean {
  return /429|quota|daily limit|rate limit|limit exceeded/i.test(msg);
}

const cachedResolveCheckout = cacheMcpResult(
  async (merchantKey: string, limit: number) => {
    const { structured, trace } = await callMcpTool(
      "simplycodes",
      "axioms_resolve_checkout",
      { merchant: merchantKey, limit },
      { useCache: true }
    );
    const status = String(structured.status || "ok");
    const refusal =
      typeof structured.refusal === "string"
        ? structured.refusal
        : typeof (structured.simplycodes as Record<string, unknown> | undefined)?.refusal === "string"
        ? String((structured.simplycodes as Record<string, unknown>).refusal)
        : "";
    if (status === "error" || isQuotaError(refusal)) {
      throw new Error(refusal || "Checkout resolution error");
    }
    return { structured, trace };
  },
  ["mcp-checkout-v1"],
  { revalidate: CHECKOUT_TTL_SECONDS }
);

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      merchant?: string;
      limit?: number;
    };
    const merchant = (body.merchant || "").trim();
    const limit = Math.min(Math.max(Number(body.limit) || 5, 1), 10);

    if (!merchant || merchant.length < 2) {
      return NextResponse.json(
        { error: "merchant is required" },
        { status: 400 }
      );
    }

    const { structured, trace } = await cachedResolveCheckout(
      merchant.toLowerCase(),
      limit
    );

    const sc =
      (structured.simplycodes as Record<string, unknown> | null | undefined) ?? {};
    const m = (sc.merchant as Record<string, unknown> | undefined) ?? {};
    const meta = (sc.meta as Record<string, unknown> | undefined) ?? {};
    const offers = Array.isArray(sc.offers)
      ? (sc.offers as SimplyCodesOffer[])
      : [];

    const data: CheckoutResolveData = {
      status: String(structured.status || "ok") as CheckoutResolveData["status"],
      verdict: typeof sc.verdict === "string" ? sc.verdict : undefined,
      capsule: typeof sc.capsule === "string" ? sc.capsule : undefined,
      checkoutLink:
        typeof structured.checkout_link === "string"
          ? structured.checkout_link
          : null,
      checkoutLinkKind:
        typeof structured.checkout_link_kind === "string"
          ? structured.checkout_link_kind
          : null,
      offers,
      merchantName: typeof m.name === "string" ? m.name : merchant,
      merchantSlug: typeof m.slug === "string" ? m.slug : merchant,
      verifiedAt:
        typeof meta.verified_at === "string" ? meta.verified_at : undefined,
      ttlSeconds:
        typeof meta.ttl_seconds === "number" ? meta.ttl_seconds : null,
      expectedDecayRate:
        typeof meta.expected_decay_rate === "number"
          ? meta.expected_decay_rate
          : null,
      freshness:
        typeof meta.freshness === "string" ? meta.freshness : undefined,
      refusal:
        typeof structured.refusal === "string"
          ? structured.refusal
          : typeof sc.refusal === "string"
          ? sc.refusal
          : undefined,
      attributionNote:
        "Verified by SimplyCodes. Links are SimplyCodes reveal/affiliate links preserved verbatim.",
    };

    return NextResponse.json({ data, trace });
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Unknown error";
    const message = isQuotaError(raw)
      ? "Daily live promo-code quota reached (50/day on Explorer plan). Resets at 00:00 UTC — cached stores and store verification remain available."
      : raw;
    return NextResponse.json(
      { data: { status: "error", offers: [], refusal: message }, error: message },
      { status: isQuotaError(raw) ? 200 : 500 }
    );
  }
}
