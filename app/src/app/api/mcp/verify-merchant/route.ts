import { NextResponse } from "next/server";
import { cacheMcpResult, callMcpTool } from "@/lib/mcp";
import type { MerchantVerificationData } from "@/lib/types";

export const maxDuration = 60;

const VERIFY_MERCHANT_TTL_SECONDS = 6 * 60 * 60; // 6 hours

const cachedVerifyMerchant = cacheMcpResult(
  async (merchantKey: string) =>
    callMcpTool(
      "simplycodes",
      "get_merchant_verification",
      { merchant: merchantKey },
      { useCache: true }
    ),
  ["mcp-verify-merchant-v1"],
  { revalidate: VERIFY_MERCHANT_TTL_SECONDS }
);

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      merchant?: string;
      forceRefresh?: boolean;
    };
    const merchant = (body.merchant || "").trim();
    if (!merchant || merchant.length < 2) {
      return NextResponse.json(
        { error: "merchant is required (exact domain or full brand name)" },
        { status: 400 }
      );
    }

    const { structured, trace } = body.forceRefresh
      ? await callMcpTool(
          "simplycodes",
          "get_merchant_verification",
          { merchant: merchant.toLowerCase() },
          { useCache: true, forceRefresh: true }
        )
      : await cachedVerifyMerchant(merchant.toLowerCase());

    if (structured.refusal) {
      const data: MerchantVerificationData = {
        status: "refused",
        refusal: String(structured.refusal),
        capsule:
          typeof structured.message === "string"
            ? structured.message
            : `SimplyCodes returned ${String(structured.refusal)} for "${merchant}". Try the exact storefront domain or full brand name.`,
      };
      return NextResponse.json({ data, trace });
    }

    const m = (structured.merchant as Record<string, unknown> | undefined) ?? {};
    const meta = (structured.meta as Record<string, unknown> | undefined) ?? {};

    const data: MerchantVerificationData = {
      status: "ok",
      merchantName: typeof m.name === "string" ? m.name : merchant,
      merchantSlug: typeof m.slug === "string" ? m.slug : merchant,
      domain: typeof m.domain === "string" ? m.domain : undefined,
      verdict: typeof structured.verdict === "string" ? structured.verdict : "UNTESTED",
      testedCount:
        typeof structured.tested_count === "number" ? structured.tested_count : null,
      workingCount:
        typeof structured.working_count === "number" ? structured.working_count : null,
      workingRate:
        typeof structured.working_rate === "number" ? structured.working_rate : null,
      lastVerifiedAt:
        typeof structured.last_verified_at === "string"
          ? structured.last_verified_at
          : null,
      freshness:
        typeof structured.freshness === "string" ? structured.freshness : "unmeasured",
      ttlSeconds:
        typeof meta.ttl_seconds === "number" ? meta.ttl_seconds : null,
      expectedDecayRate:
        typeof meta.expected_decay_rate === "number"
          ? meta.expected_decay_rate
          : null,
      capsule: typeof structured.capsule === "string" ? structured.capsule : undefined,
      caveats: Array.isArray(structured.caveats)
        ? structured.caveats.map(String)
        : [],
      methodologyUrl:
        typeof meta.methodology_url === "string"
          ? meta.methodology_url
          : "https://mcp.simplycodes.com/#envelope",
    };

    return NextResponse.json({ data, trace });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      {
        data: { status: "error", capsule: message },
        error: message,
      },
      { status: 500 }
    );
  }
}
