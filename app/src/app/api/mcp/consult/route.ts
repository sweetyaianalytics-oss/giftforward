import { NextResponse } from "next/server";
import { cacheMcpResult, callMcpTool, inferKnownCategorySlug } from "@/lib/mcp";
import type { TruthConsultData, TruthLaw } from "@/lib/types";

export const maxDuration = 60;

const CONSULT_TTL_SECONDS = 24 * 60 * 60; // 24 hours — Axioms ground-truth laws are stable

const cachedConsult = cacheMcpResult(
  async (category: string, topic: string, question: string) => {
    const args: Record<string, unknown> = {};
    if (category) args.category = category;
    else if (topic) args.topic = topic;
    if (question) args.question = question;
    return callMcpTool("axioms", "axioms_consult", args, { useCache: true });
  },
  ["mcp-consult-v1"],
  { revalidate: CONSULT_TTL_SECONDS }
);

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      category?: string;
      topic?: string;
      question?: string;
      forceRefresh?: boolean;
    };

    const explicitCategory = body.category?.trim();
    const rawTopic = body.topic?.trim();
    const question = body.question?.trim();

    const inferredSlug =
      explicitCategory || (rawTopic ? inferKnownCategorySlug(rawTopic) : undefined);

    if (!inferredSlug && !rawTopic) {
      return NextResponse.json(
        { error: "Provide category or topic" },
        { status: 400 }
      );
    }

    const catArg = inferredSlug || "";
    const topicArg = inferredSlug ? "" : (rawTopic || "").slice(0, 200);
    const questionArg = (question || "").slice(0, 500);

    const { structured, text, trace } = body.forceRefresh
      ? await callMcpTool(
          "axioms",
          "axioms_consult",
          {
            ...(catArg ? { category: catArg } : { topic: topicArg }),
            ...(questionArg ? { question: questionArg } : {}),
          },
          { useCache: true, forceRefresh: true }
        )
      : await cachedConsult(catArg, topicArg, questionArg);

    const status = String(structured.status || "error") as TruthConsultData["status"];
    const pack = (structured.pack as Record<string, unknown> | undefined) ?? {};
    const rawLaws = Array.isArray(pack.laws) ? pack.laws : [];

    const laws: TruthLaw[] = rawLaws.map((l) => {
      const obj = l as Record<string, unknown>;
      return {
        id: String(obj.id || ""),
        text: String(obj.text || ""),
        tier: String(obj.tier || "probable"),
        layer: String(obj.layer || "L1"),
      };
    });

    // Extract CONSULT_FOCUS line if present in raw text
    const focusMatch = text.match(/CONSULT_FOCUS:\s*(.+)/);

    const data: TruthConsultData = {
      status,
      category: typeof pack.category === "string" ? pack.category : undefined,
      pack_id: typeof pack.pack_id === "string" ? pack.pack_id : undefined,
      corpus_epoch:
        typeof pack.corpus_epoch === "string" ? pack.corpus_epoch : undefined,
      laws,
      reason:
        typeof structured.reason === "string" ? structured.reason : undefined,
      consultFocus: focusMatch ? focusMatch[1].trim() : undefined,
      rawText: text.slice(0, 1200),
    };

    return NextResponse.json({ data, trace });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json(
      { data: { status: "error", laws: [], reason: message }, error: message },
      { status: 500 }
    );
  }
}
