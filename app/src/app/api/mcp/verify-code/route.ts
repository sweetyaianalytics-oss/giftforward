import { NextResponse } from "next/server";
import { cacheMcpResult, callMcpTool } from "@/lib/mcp";
import type { SimplyCodesOffer, VerifyCodeData } from "@/lib/types";

export const maxDuration = 60;

const VERIFY_CODE_TTL_SECONDS = 6 * 60 * 60; // 6 hours

function isQuotaError(msg: string): boolean {
  return /429|quota|daily limit|rate limit|limit exceeded/i.test(msg);
}

const cachedVerifyCode = cacheMcpResult(
  async (merchantKey: string, promoKey: string) => {
    const result = await callMcpTool(
      "simplycodes",
      "verify_promo_code",
      { merchant: merchantKey, promo_code: promoKey },
      { useCache: true }
    );
    if (typeof result.structured.refusal === "string" && isQuotaError(result.structured.refusal)) {
      throw new Error(result.structured.refusal);
    }
    return result;
  },
  ["mcp-verify-code-v1"],
  { revalidate: VERIFY_CODE_TTL_SECONDS }
);

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      merchant?: string;
      promoCode?: string;
    };
    const merchant = (body.merchant || "").trim();
    const promoCode = (body.promoCode || "").trim();

    if (!merchant || !promoCode) {
      return NextResponse.json(
        { error: "Both merchant and promoCode are required" },
        { status: 400 }
      );
    }

    const { structured, trace } = await cachedVerifyCode(
      merchant.toLowerCase(),
      promoCode.toUpperCase()
    );

    if (structured.refusal) {
      const data: VerifyCodeData = {
        status: "refused",
        offers: [],
        refusal: String(structured.refusal),
        capsule:
          typeof structured.message === "string"
            ? structured.message
            : `SimplyCodes refused verification: ${String(structured.refusal)}`,
      };
      return NextResponse.json({ data, trace });
    }

    const meta = (structured.meta as Record<string, unknown> | undefined) ?? {};
    const offers = Array.isArray(structured.offers)
      ? (structured.offers as SimplyCodesOffer[])
      : [];

    const data: VerifyCodeData = {
      status: "ok",
      verdict: typeof structured.verdict === "string" ? structured.verdict : "UNTESTED",
      capsule: typeof structured.capsule === "string" ? structured.capsule : undefined,
      offers,
      codeRef:
        typeof structured.code_ref === "string" ? structured.code_ref : null,
      verifiedAt:
        typeof meta.verified_at === "string" ? meta.verified_at : undefined,
    };

    return NextResponse.json({ data, trace });
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Unknown error";
    const message = isQuotaError(raw)
      ? "SimplyCodes request limit reached. Try again later."
      : "SimplyCodes unavailable. Please try again later.";
    return NextResponse.json(
      { data: { status: "error", offers: [], refusal: message }, error: message },
      { status: isQuotaError(raw) ? 200 : 500 }
    );
  }
}
