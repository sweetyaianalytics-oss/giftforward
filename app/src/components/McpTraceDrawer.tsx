"use client";

import {
  Activity,
  CheckCircle2,
  Clock,
  Database,
  Gift,
  ShieldCheck,
  X,
} from "lucide-react";
import type { McpTraceEntry } from "@/lib/types";

interface Props {
  open: boolean;
  onClose: () => void;
  traces: McpTraceEntry[];
}

export function McpTraceDrawer({ open, onClose, traces }: Props) {
  if (!open) return null;

  const liveCount = traces.filter((t) => !t.cached && !t.local).length;
  const promoCapCount = traces.filter((t) => t.promoCapImpact && !t.cached).length;
  const serversSeen = new Set(
    traces.filter((t) => t.server !== "gemini").map((t) => t.server)
  ).size;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-stone-950/35 backdrop-blur-[2px]">
      <div className="flex h-full w-full max-w-lg flex-col bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-stone-200 bg-[var(--season-deep)] px-5 py-4 text-white">
          <div className="flex items-center gap-2.5">
            <Activity className="h-5 w-5 text-emerald-300" />
            <div>
              <h2 className="text-sm font-semibold tracking-wide">
                Live MCP Proof &amp; Audit Trace
              </h2>
              <p className="text-xs text-emerald-100/80">
                {serversSeen} MCP server{serversSeen === 1 ? "" : "s"} active ·{" "}
                {liveCount} live calls · {promoCapCount} promo-cap calls used
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-emerald-100 hover:bg-white/10"
            aria-label="Close MCP trace drawer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="border-b border-stone-200 bg-stone-50 px-5 py-3 text-xs leading-relaxed text-stone-600">
          Live calls in <strong>GiftForward</strong> across{" "}
          <strong>3 MCP servers + Gemini</strong>:{" "}
          <code className="rounded bg-rose-100/80 px-1 py-0.5 text-[11px] text-rose-900">
            mcp.myregistry.com/mcp/v2
          </code>
          ,{" "}
          <code className="rounded bg-indigo-100/80 px-1 py-0.5 text-[11px] text-indigo-900">
            mcp.axioms.ai/mcp
          </code>
          ,{" "}
          <code className="rounded bg-emerald-100/80 px-1 py-0.5 text-[11px] text-emerald-900">
            mcp.axioms.ai/mcp/deals
          </code>
          , and{" "}
          <code className="rounded bg-amber-100/80 px-1 py-0.5 text-[11px] text-amber-900">
            Gemini · wish parsing and price search
          </code>
          .
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {traces.length === 0 ? (
            <p className="py-12 text-center text-sm text-stone-500">
              No MCP calls recorded yet. Load a registry or click any card action
              to trigger a live call.
            </p>
          ) : (
            traces.map((t) => (
              <div
                key={t.id}
                className="rounded-xl border border-stone-200 bg-white p-3.5 shadow-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        t.server === "myregistry"
                          ? "bg-rose-50 text-rose-700"
                          : t.server === "axioms"
                          ? "bg-indigo-50 text-indigo-700"
                          : t.server === "simplycodes"
                          ? "bg-emerald-50 text-emerald-700"
                          : "bg-amber-50 text-amber-700"
                      }`}
                    >
                      {t.server === "myregistry" ? (
                        <Gift className="h-3 w-3" />
                      ) : t.server === "axioms" ? (
                        <ShieldCheck className="h-3 w-3" />
                      ) : (
                        <Database className="h-3 w-3" />
                      )}
                      {t.server}
                    </span>
                    <code className="text-xs font-bold text-stone-900">
                      {t.tool}
                    </code>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      t.status === "VERIFIED_OK" ||
                      t.status === "ok" ||
                      t.status.endsWith("success") ||
                      t.status === "graded"
                        ? "bg-emerald-100 text-emerald-800"
                        : t.status === "CONFIDENT_NO" ||
                          t.status === "not_covered" ||
                          t.status === "pending"
                        ? "bg-amber-100 text-amber-800"
                        : "bg-stone-100 text-stone-700"
                    }`}
                  >
                    {t.cached ? "cached" : t.status}
                  </span>
                </div>

                <div className="mt-2 rounded-lg bg-stone-50 px-2.5 py-1.5 font-mono text-[11px] text-stone-700 break-all">
                  {t.server === "gemini" ? t.endpoint : JSON.stringify(t.args)}
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    {t.local ? "local fallback" : t.cached ? "cached" : `${t.latencyMs}ms live`}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                    {new Date(t.timestamp).toLocaleTimeString()}
                  </span>
                  {t.promoCapImpact && !t.cached && (
                    <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700">
                      promo-cap call
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
