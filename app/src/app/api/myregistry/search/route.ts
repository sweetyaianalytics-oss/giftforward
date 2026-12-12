import { NextResponse } from "next/server";
import { callMcpTool } from "@/lib/mcp";
import type { MyRegistrySearchResult } from "@/lib/types";

export const maxDuration = 60;

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const q = (searchParams.get("q") || "").trim();
    if (!q) {
      return NextResponse.json({ results: [], traces: [] });
    }

    const { structured, trace } = await callMcpTool(
      "myregistry",
      "search_registries",
      {
        request: {
          keywords: q,
          registryTypes: ["GiftList"],
          resultCount: 8,
        },
      },
      { useCache: true }
    );

    if (!Array.isArray(structured.data)) throw new Error("Invalid registry search response");
    const raw = structured.data as Array<Record<string, unknown>>;

    const results: MyRegistrySearchResult[] = raw
      .map((r) => ({
        registryId: Number(r.registryId),
        registryType:
          typeof r.registryType === "string" ? r.registryType : undefined,
        firstName: typeof r.firstName === "string" ? r.firstName : undefined,
        lastName: typeof r.lastName === "string" ? r.lastName : undefined,
        city: typeof r.city === "string" ? r.city : undefined,
        state: typeof r.state === "string" ? r.state : undefined,
        registryUrl:
          typeof r.registryUrl === "string" ? r.registryUrl : undefined,
      }))
      .filter((r) => Number.isFinite(r.registryId) && r.registryId > 0);

    return NextResponse.json({ results, trace });
  } catch {
    const message = "Service unavailable. Please try again later.";
    return NextResponse.json({ error: message, results: [] }, { status: 500 });
  }
}
