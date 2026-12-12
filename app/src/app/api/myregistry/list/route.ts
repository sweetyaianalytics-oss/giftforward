import { NextResponse } from "next/server";
import { callMcpTool } from "@/lib/mcp";
import { classifyGiftForAxioms, resolveGiftDomain } from "@/lib/myregistry";
import type { McpTraceEntry, MyRegistryInfo, RegistryItem } from "@/lib/types";

interface RawMyRegistryGift {
  giftId?: number | string;
  title?: string;
  websiteDisplayName?: string;
  price?: number | string;
  giftUrl?: string;
  giftPurchaseUrl?: string;
  imageUrl?: string;
  desired?: number;
  received?: number;
  isPurchased?: boolean;
  isUnavailable?: boolean;
  favorite?: boolean;
}

/** Only MyRegistry's own purchase page is passed to the browser. */
function myRegistryPurchaseUrl(raw?: string): string | undefined {
  try {
    const u = new URL(raw || "");
    return u.protocol === "https:" && u.hostname === "www.myregistry.com" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export const maxDuration = 60;

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const registryId = Number(searchParams.get("registryId") || "379873");
    if (!Number.isFinite(registryId) || registryId <= 0) {
      return NextResponse.json(
        { error: "Valid numeric registryId is required" },
        { status: 400 }
      );
    }

    const traces: McpTraceEntry[] = [];

    // 1. Live MCP calls to https://mcp.myregistry.com/mcp/v2
    const [regRes, giftsRes] = await Promise.all([
      callMcpTool(
        "myregistry",
        "get_registry",
        { registryId },
        { useCache: true }
      ),
      callMcpTool(
        "myregistry",
        "list_gifts_registry",
        { registryId, purchaseStatus: "available" },
        { useCache: true }
      ),
    ]);

    traces.push(regRes.trace, giftsRes.trace);

    const regData =
      (regRes.structured.data as Record<string, unknown> | undefined) ??
      regRes.structured;
    const giftsContainer =
      (giftsRes.structured.data as Record<string, unknown> | undefined) ??
      giftsRes.structured;
    if (!Array.isArray(giftsContainer.gifts) && !Array.isArray(giftsContainer)) {
      throw new Error("Invalid registry response");
    }
    const rawGifts: RawMyRegistryGift[] = Array.isArray(giftsContainer.gifts)
      ? (giftsContainer.gifts as RawMyRegistryGift[])
      : Array.isArray(giftsContainer)
      ? (giftsContainer as unknown as RawMyRegistryGift[])
      : [];

    // Classify all gifts first, then resolve real storefront domains for top covered + first several uncovered
    const classified = rawGifts
      .filter((g) => g.title && !g.isUnavailable)
      .map((g, idx) => {
        const cls = classifyGiftForAxioms(g.title || "");
        return { raw: g, cls, idx };
      });

    // Prioritize Axioms-covered gifts first so the demo highlights them right away
    classified.sort((a, b) => {
      if (a.cls.covered !== b.cls.covered) return a.cls.covered ? -1 : 1;
      return a.idx - b.idx;
    });

    // Resolve domains in parallel for the top 20 items (fast + avoids hammering 68 redirect URLs)
    // Show every Axioms-covered gift (cameras, printers and cookware sort after the toys), at least 24 in all.
    const coveredTotal = classified.filter((c) => c.cls.covered).length;
    const topSlice = classified.slice(0, Math.min(Math.max(24, coveredTotal), 48));
    const resolvedDomains = await Promise.all(
      topSlice.map((entry) => resolveGiftDomain(entry.raw))
    );

    const items: RegistryItem[] = topSlice.map((entry, i) => {
      const g = entry.raw;
      const dom = resolvedDomains[i];
      const merchant = dom.domain || (g.websiteDisplayName || "unknown").trim();
      const priceNum =
        typeof g.price === "number"
          ? g.price
          : Number(String(g.price || "0").replace(/[^0-9.]/g, "")) || 0;

      return {
        id: `mr-${registryId}-${g.giftId ?? i}`,
        source: "myregistry",
        giftId: g.giftId != null ? String(g.giftId) : undefined,
        purchaseUrl: myRegistryPurchaseUrl(g.giftPurchaseUrl),
        childName: "SantaCAN Wish",
        ageGroup: `#${g.giftId ?? i + 1}`,
        wishNote: `Listed on MyRegistry (${g.websiteDisplayName || merchant})${
          dom.via ? ` · domain verified via ${dom.via}` : ""
        }. Price is as listed on MyRegistry, not live.`,
        title: (g.title || "Untitled Gift").trim(),
        merchant,
        merchantDisplay: (g.websiteDisplayName || merchant).trim(),
        merchantVia: dom.via || undefined,
        categorySlug: entry.cls.categorySlug,
        topicQuery: (g.title || "").trim(),
        consultQuestion: entry.cls.consultQuestion,
        sampleClaim: entry.cls.sampleClaim,
        estimatedPrice: Math.round(priceNum),
        priceSourceLabel: "listed on MyRegistry",
        imageUrl: g.imageUrl || undefined,
        priority: g.favorite ? "high" : "standard",
        claimed: Boolean(g.isPurchased),
        tag: entry.cls.tag,
        axiomsCovered: entry.cls.covered,
      };
    });

    const firstName =
      typeof regData.firstName === "string" ? regData.firstName : "";
    const lastName =
      typeof regData.lastName === "string" ? regData.lastName : "";
    const combinedName = `${firstName} ${lastName}`.trim();

    const registry: MyRegistryInfo = {
      registryId,
      title:
        (typeof regData.registryName === "string" && regData.registryName) ||
        combinedName ||
        `MyRegistry List #${registryId}`,
      city: typeof regData.city === "string" ? regData.city : undefined,
      state: typeof regData.state === "string" ? regData.state : undefined,
      registryType:
        typeof regData.registryType === "string"
          ? regData.registryType
          : "GiftList",
      registryUrl:
        typeof regData.registryUrl === "string"
          ? regData.registryUrl
          : undefined,
      totalGifts: rawGifts.length,
      coveredCount: classified.filter((c) => c.cls.covered).length,
    };

    return NextResponse.json({ registry, items, traces });
  } catch {
    const message = "Service unavailable. Please try again later.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
