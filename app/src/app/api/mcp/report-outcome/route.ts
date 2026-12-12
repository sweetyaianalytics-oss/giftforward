import { NextResponse } from "next/server";
import { callMcpTool } from "@/lib/mcp";

export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      merchant?: string;
      codeRef?: string;
      outcome?: "worked" | "failed" | "expired" | "not_applicable";
      issue?: "expired" | "minimum_not_met" | "excluded_items" | "invalid" | "other";
      orderValue?: number;
      notes?: string;
    };

    if (!body.merchant || !body.codeRef || !body.outcome) {
      return NextResponse.json(
        { error: "merchant, codeRef, and outcome are required" },
        { status: 400 }
      );
    }

    const args: Record<string, unknown> = {
      merchant: body.merchant.trim(),
      code_ref: body.codeRef.trim(),
      outcome: body.outcome,
    };
    if (body.outcome === "failed" && body.issue) {
      args.issue = body.issue;
    }
    if (typeof body.orderValue === "number" && body.orderValue >= 0) {
      args.order_value = body.orderValue;
    }
    if (body.notes?.trim()) {
      args.notes = body.notes.trim().slice(0, 500);
    }

    const { structured, text, trace } = await callMcpTool(
      "simplycodes",
      "report_code_outcome",
      args,
      { useCache: false }
    );

    if (structured.recorded !== true) throw new Error("Outcome unconfirmed");
    return NextResponse.json({
      data: {
        recorded: true,
        outcome: structured.outcome ?? body.outcome,
        standingNote: structured.standing_note ?? text,
      },
      trace,
    });
  } catch {
    const message = "Service unavailable. Please try again later.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
