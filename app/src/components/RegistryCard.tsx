"use client";

import { useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  Bell,
  BellRing,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  HeartHandshake,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  ThumbsDown,
  ThumbsUp,
  TrendingUp,
} from "lucide-react";
import { safeReadJson } from "@/lib/http";
import {
  downloadWatchlistReminderIcs,
  evaluateGiftValue,
  formatFutureEndsOn,
  isOfferReliable,
  isOfferStaleOrFailing,
} from "@/lib/value-signal";
import type {
  CheckoutResolveData,
  LivePriceResult,
  McpTraceEntry,
  MerchantVerificationData,
  GiftClaim,
  RegistryItem,
  TruthConsultData,
  VerifyCodeData,
} from "@/lib/types";

interface Props {
  item: RegistryItem;
  verification?: MerchantVerificationData;
  verifyingMerchant: boolean;
  isWatched?: boolean;
  onToggleWatch?: (id: string) => void;
  onCheckoutLoaded?: (merchant: string, data: CheckoutResolveData) => void;
  onToggleClaim: (id: string) => void;
  onTrace: (trace: McpTraceEntry) => void;
  /** Shared, signed-in claiming. Left out where the site has it switched off. */
  claiming?: {
    loading: boolean;
    signedIn: boolean;
    claim?: GiftClaim;
    busy: boolean;
    error?: string;
    onClaim: () => void;
    onRelease: () => void;
  };
}

function formatUntil(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "the hold ends";
  return d.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });
}

function formatDate(iso?: string | null): string {
  if (!iso) return "unknown date";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function RegistryCard({
  item,
  verification,
  verifyingMerchant,
  isWatched = false,
  onToggleWatch,
  onCheckoutLoaded,
  onToggleClaim,
  onTrace,
  claiming,
}: Props) {
  const claim = claiming?.claim;
  const isClaimed = claiming ? Boolean(claim) : item.claimed;
  const [activeTab, setActiveTab] = useState<
    null | "truth" | "deals" | "price"
  >(null);

  const [truth, setTruth] = useState<TruthConsultData | null>(null);
  const [loadingTruth, setLoadingTruth] = useState(false);

  const [checkout, setCheckout] = useState<CheckoutResolveData | null>(null);
  const [loadingCheckout, setLoadingCheckout] = useState(false);

  const [priceData, setPriceData] = useState<LivePriceResult | null>(null);
  const [priceTrace, setPriceTrace] = useState<McpTraceEntry | null>(null);
  const [loadingPrice, setLoadingPrice] = useState(false);

  const [promoInput, setPromoInput] = useState("");
  const [verifyCodeResult, setVerifyCodeResult] =
    useState<VerifyCodeData | null>(null);
  const [verifyingCode, setVerifyingCode] = useState(false);

  const [reportedCodes, setReportedCodes] = useState<Record<string, string>>(
    {}
  );

  async function runTruthConsult() {
    setActiveTab("truth");
    if (truth) return;
    setLoadingTruth(true);
    try {
      const res = await fetch("/api/mcp/consult", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: item.categorySlug,
          topic: item.topicQuery,
          question: item.consultQuestion,
        }),
      });
      const json = await safeReadJson<{
        trace?: McpTraceEntry;
        data: TruthConsultData;
      }>(res);
      if (json.trace) onTrace(json.trace);
      setTruth(json.data);
    } catch (e) {
      setTruth({
        status: "error",
        laws: [],
        reason: e instanceof Error ? e.message : "Failed to consult Axioms",
      });
    } finally {
      setLoadingTruth(false);
    }
  }

  async function runCheckoutResolve() {
    setActiveTab("deals");
    if (checkout) return;
    setLoadingCheckout(true);
    try {
      const res = await fetch("/api/mcp/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant: item.merchant,
          limit: 4,
        }),
      });
      const json = await safeReadJson<{
        trace?: McpTraceEntry;
        data: CheckoutResolveData;
      }>(res);
      if (json.trace) onTrace(json.trace);
      setCheckout(json.data);
      if (json.data && onCheckoutLoaded) {
        onCheckoutLoaded(item.merchant, json.data);
      }
    } catch (e) {
      setCheckout({
        status: "error",
        offers: [],
        refusal: e instanceof Error ? e.message : "Failed to load deals",
      });
    } finally {
      setLoadingCheckout(false);
    }
  }

  async function runLivePrice() {
    setActiveTab("price");
    if (loadingPrice) return;
    if (priceData?.available && priceTrace && Date.now() - Date.parse(priceTrace.timestamp) < 300_000) {
      onTrace({
        ...priceTrace, id: crypto.randomUUID(), timestamp: new Date().toISOString(),
        status: "cached", cached: true, latencyMs: 0,
      });
      return;
    }
    setLoadingPrice(true);
    try {
      const res = await fetch("/api/gemini/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "price",
          title: item.title,
          merchant: item.merchant,
        }),
      });
      const json = await safeReadJson<{
        traces?: McpTraceEntry[];
        data?: LivePriceResult;
      }>(res);
      json.traces?.forEach(onTrace);
      setPriceTrace(json.traces?.at(-1) ?? null);
      setPriceData(json.data ?? { available: false });
    } catch {
      setPriceData({ available: false });
    } finally {
      setLoadingPrice(false);
    }
  }

  async function handleVerifyPromoCode(e: React.FormEvent) {
    e.preventDefault();
    const code = promoInput.trim();
    if (!code) return;
    setVerifyingCode(true);
    setVerifyCodeResult(null);
    try {
      const res = await fetch("/api/mcp/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant: item.merchant,
          promoCode: code,
        }),
      });
      const json = await safeReadJson<{
        trace?: McpTraceEntry;
        data: VerifyCodeData;
      }>(res);
      if (json.trace) onTrace(json.trace);
      setVerifyCodeResult(json.data);
    } catch (err) {
      setVerifyCodeResult({
        status: "error",
        offers: [],
        refusal: err instanceof Error ? err.message : "Check failed",
      });
    } finally {
      setVerifyingCode(false);
    }
  }

  async function handleReportOutcome(
    codeRef: string,
    outcome: "worked" | "failed"
  ) {
    setReportedCodes((prev) => ({ ...prev, [codeRef]: "sending" }));
    try {
      const res = await fetch("/api/mcp/report-outcome", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merchant: item.merchant,
          codeRef,
          outcome,
          issue: outcome === "failed" ? "invalid" : undefined,
          orderValue: item.estimatedPrice,
          notes: `Reported from GiftForward (${item.title.slice(0, 60)})`,
        }),
      });
      const json = await safeReadJson<{ data?: { recorded?: boolean }; trace?: McpTraceEntry }>(res);
      if (json.trace) onTrace(json.trace);
      if (!res.ok || json.data?.recorded !== true) throw new Error("Outcome unconfirmed");
      setReportedCodes((prev) => ({ ...prev, [codeRef]: outcome }));
    } catch {
      setReportedCodes((prev) => ({ ...prev, [codeRef]: "error" }));
    }
  }

  const verdict = verification?.verdict;
  const isVerifiedOk = verdict === "VERIFIED_OK";
  const isConfidentNo = verdict === "CONFIDENT_NO";
  const valueSignal = evaluateGiftValue(verification, checkout);

  // "Pay less only where it's proven": drop failed, red, unproven, or >30-day stale codes.
  const allOffers = checkout?.offers ?? [];
  const shownOffers = allOffers
    .filter((o) => o.verified === true && !isOfferStaleOrFailing(o))
    // Most reliable & storewide code first, so the first one a donor sees is the best bet.
    .sort((a, b) => {
      const storeDiff = Number(Boolean(b.storewide)) - Number(Boolean(a.storewide));
      if (storeDiff !== 0) return storeDiff;
      return (b.success_rate ?? -1) - (a.success_rate ?? -1);
    });
  const hiddenOffers = allOffers.length - shownOffers.length;

  return (
    <article
      className={`flex flex-col rounded-2xl border bg-white transition-all ${
        isClaimed
          ? "border-emerald-300 ring-1 ring-emerald-200"
          : "border-stone-200/90 hover:border-stone-300 shadow-xs"
      }`}
    >
      {/* Card Header */}
      <div className="p-5 pb-4">
        {/* Buy Now / Watch Later Value Signal Bar */}
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {valueSignal.status === "buy_now" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-900">
                <TrendingUp className="h-3 w-3 text-emerald-700" />
                {valueSignal.badgeLabel}
              </span>
            ) : valueSignal.status === "watch_later" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
                <Clock className="h-3 w-3 text-amber-700" />
                {valueSignal.badgeLabel}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] font-medium text-stone-500">
                <Loader2 className="h-3 w-3 animate-spin" />
                {valueSignal.badgeLabel}
              </span>
            )}
            {valueSignal.freshnessHint && (
              <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-600">
                {valueSignal.freshnessHint}
              </span>
            )}
          </div>

          {onToggleWatch && (
            <button
              type="button"
              onClick={() => onToggleWatch(item.id)}
              aria-pressed={isWatched}
              className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold transition ${
                isWatched
                  ? "bg-amber-500 text-white hover:bg-amber-600"
                  : "border border-stone-300 bg-white text-stone-600 hover:border-amber-500 hover:text-amber-800"
              }`}
              title={
                isWatched
                  ? "Remove from Watchlist"
                  : "Save to Watchlist to re-check for better deals later"
              }
            >
              {isWatched ? (
                <>
                  <BellRing className="h-3 w-3" />
                  Watching
                </>
              ) : (
                <>
                  <Bell className="h-3 w-3" />
                  Watch
                </>
              )}
            </button>
          )}
        </div>

        {/* Title, Thumbnail & Listed Price */}
        <div className="flex items-start gap-3">
          {item.imageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={item.imageUrl}
              alt={item.title}
              className="h-16 w-16 shrink-0 rounded-xl border border-stone-200 bg-stone-50 object-contain p-1"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="text-sm font-bold leading-snug text-stone-900 sm:text-base">
                {item.title}
              </h3>
              {item.estimatedPrice > 0 && (
                <div className="shrink-0 text-right">
                  <div className="text-base font-bold text-stone-900">
                    ${item.estimatedPrice}
                  </div>
                  {item.priceSourceLabel && (
                    <div className="text-[11px] text-stone-500">
                      {item.priceSourceLabel}
                    </div>
                  )}
                </div>
              )}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-stone-600">
              {item.source === "myregistry"
                ? `From ${item.merchantDisplay}${item.priority === "high" ? " · a top wish" : ""}`
                : item.wishNote}
            </p>
          </div>
        </div>

        {/* What SimplyCodes knows about this store (free lookup, no promo-cap spend) */}
        <p className="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-stone-600">
          {verifyingMerchant && !verification ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Checking {item.merchant} with SimplyCodes
            </>
          ) : isVerifiedOk ? (
            <>
              <BadgeCheck className="h-4 w-4 text-emerald-700" />
              <span className="font-semibold text-emerald-800">
                {verification?.workingCount ?? 0} working{" "}
                {(verification?.workingCount ?? 0) === 1 ? "code" : "codes"} at {item.merchant}
              </span>
              <span>
                · SimplyCodes, {verification?.testedCount ?? 0} tests
                {verification?.lastVerifiedAt ? `, ${formatDate(verification.lastVerifiedAt)}` : ""}
              </span>
            </>
          ) : isConfidentNo ? (
            <>
              <ShieldAlert className="h-4 w-4 text-amber-700" />
              <span className="font-semibold text-amber-900">No working codes at {item.merchant}</span>
              <span>
                · SimplyCodes, {verification?.testedCount ?? 0} tests
                {verification?.lastVerifiedAt ? `, ${formatDate(verification.lastVerifiedAt)}` : ""}
              </span>
              <button
                type="button"
                onClick={() =>
                  downloadWatchlistReminderIcs(
                    [item],
                    verification ? { [item.merchant]: verification } : {}
                  )
                }
                className="ml-1 inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
              >
                <CalendarPlus className="h-3 w-3" />
                Remind (.ics)
              </button>
            </>
          ) : (
            <>
              <AlertTriangle className="h-3.5 w-3.5 text-stone-500" />
              <span>
                {verification?.status === "refused" && verification.refusal
                  ? verification.refusal
                  : verification?.status === "error"
                  ? `Could not reach SimplyCodes to check ${item.merchant}`
                  : `SimplyCodes has not verified codes at ${item.merchant}`}
              </span>
            </>
          )}
        </p>

        {/* Three questions a donor asks, then the claim */}
        <div className="mt-4 space-y-2">
          <div className="grid grid-cols-3 gap-2">
          {(
            [
              ["truth", "Good gift?", runTruthConsult],
              ["deals", "Promo codes", runCheckoutResolve],
              ["price", "Check price", runLivePrice],
            ] as const
          ).map(([tab, label, run]) => (
            <button
              key={tab}
              aria-expanded={activeTab === tab}
              onClick={() => (activeTab === tab ? setActiveTab(null) : run())}
              className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 py-2 text-xs font-semibold transition ${
                activeTab === tab
                  ? "bg-[var(--season-deep)] text-white"
                  : "border border-stone-300 bg-white text-stone-800 hover:border-[var(--season-deep)]"
              }`}
            >
              {label}
              {activeTab === tab ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          ))}
          </div>
          {!claiming && process.env.NODE_ENV === "production" ? (
            <span className="text-sm text-stone-600">Shared claiming unavailable for this item</span>
          ) : !claiming ? (
            <button
              onClick={() => onToggleClaim(item.id)}
              aria-pressed={item.claimed}
              className={`flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold transition ${
                item.claimed
                  ? "bg-emerald-700 text-white hover:bg-emerald-800"
                  : "bg-[var(--season-accent)] text-white hover:brightness-110"
              }`}
            >
              {item.claimed ? <Check className="h-3.5 w-3.5" /> : <HeartHandshake className="h-3.5 w-3.5" />}
              {item.claimed ? "Claimed" : "Claim this gift"}
            </button>
          ) : claiming.loading ? (
            <span className="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold border border-stone-200 bg-stone-50 text-stone-500">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Checking claims
            </span>
          ) : claim?.mine ? (
            <span className="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold bg-emerald-700 text-white">
              <Check className="h-3.5 w-3.5" />
              Claimed by you
            </span>
          ) : claim ? (
            <span className="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold bg-stone-200 text-stone-700">
              <Check className="h-3.5 w-3.5" />
              Claimed by {claim.by}
            </span>
          ) : !claiming.signedIn ? (
            <a
              href="/sign-in"
              className="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold bg-[var(--season-accent)] text-white transition hover:brightness-110"
            >
              <HeartHandshake className="h-3.5 w-3.5" />
              Sign in to claim
            </a>
          ) : (
            <button
              onClick={claiming.onClaim}
              disabled={claiming.busy}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2.5 text-[13px] font-semibold bg-[var(--season-accent)] text-white transition hover:brightness-110 disabled:opacity-60"
            >
              {claiming.busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <HeartHandshake className="h-3.5 w-3.5" />
              )}
              Claim this gift
            </button>
          )}
        </div>

        {claiming?.error && (
          <p role="alert" className="mt-3 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs text-rose-900">
            {claiming.error}
          </p>
        )}

        {claiming && claim?.mine && (
          <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-3">
            <p className="text-xs leading-relaxed text-emerald-950">
              <strong>This gift is held for you until {formatUntil(claim.expiresAt)}.</strong>{" "}
              MyRegistry shows the charity&rsquo;s shipping address and sends you to the store. After you pay,
              press &ldquo;I Bought this Gift Already&rdquo; there so it comes off the charity&rsquo;s list.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {item.purchaseUrl ? (
                <a
                  href={item.purchaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
                >
                  Buy on MyRegistry
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              ) : (
                <span className="text-xs text-emerald-900">
                  MyRegistry gave no purchase link for this gift. Open the registry to buy it.
                </span>
              )}
              <button
                onClick={claiming.onRelease}
                disabled={claiming.busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-900 hover:bg-emerald-100 disabled:opacity-60"
              >
                Release claim
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Expandable Panel: Axioms Truth Graph (axioms_consult + axioms_check) */}
      {activeTab === "truth" && (
        <div className="border-t border-stone-200 bg-stone-50 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-stone-900">
              What the research says · Axioms
            </div>
            {truth?.category && (
              <span className="text-[11px] text-stone-500">
                {truth.category} research{truth.corpus_epoch ? `, ${truth.corpus_epoch}` : ""}
              </span>
            )}
          </div>

          {loadingTruth ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-stone-600">
              <Loader2 className="h-4 w-4 animate-spin" />
              Asking Axioms
            </div>
          ) : truth?.status === "ok" && truth.laws.length > 0 ? (
            <div className="mt-3 space-y-2">
              {truth.laws.slice(0, 3).map((law) => (
                <div
                  key={law.id}
                  className="rounded-xl border border-stone-200 bg-white p-3 text-xs leading-relaxed text-stone-800"
                >
                  <div className="mb-1 flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                        law.tier === "forged"
                          ? "bg-emerald-100 text-emerald-800"
                          : "bg-amber-100 text-amber-800"
                      }`}
                    >
                      {law.tier}
                    </span>
                    <span className="font-mono text-[10px] text-stone-400">
                      {law.id}
                    </span>
                  </div>
                  <p>{law.text}</p>
                </div>
              ))}
              {truth.consultFocus && (
                <p className="text-[11px] text-stone-600">
                  <strong>Focus:</strong> {truth.consultFocus}
                </p>
              )}
            </div>
          ) : (
            <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle className="h-4 w-4 text-amber-700" />
                {truth?.status === "error" ? "Axioms research is unavailable" : "Axioms has no research on this kind of gift"}
              </div>
              <p className="mt-1 leading-relaxed text-amber-900/90">
                So there is no buying advice to show here. Nothing is made up to fill the gap.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Expandable Panel: SimplyCodes Deals & Code Verifier */}
      {activeTab === "deals" && (
        <div className="border-t border-stone-200 bg-stone-50 px-5 py-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-stone-900">
              Promo codes at {item.merchant} · SimplyCodes
            </div>
            {checkout?.verifiedAt && (
              <span className="text-[11px] text-stone-500">
                Verified {formatDate(checkout.verifiedAt)}
              </span>
            )}
          </div>

          {loadingCheckout ? (
            <div className="mt-3 flex items-center gap-2 text-xs text-emerald-800">
              <Loader2 className="h-4 w-4 animate-spin" />
              Asking SimplyCodes
            </div>
          ) : checkout ? (
            <div className="mt-3 space-y-3">
              {shownOffers.length > 0 && (
                <div className="rounded-xl border border-stone-200 bg-white p-3.5">
                  <ol className="list-decimal space-y-1 pl-4 text-xs leading-relaxed text-stone-700">
                    <li>Press &ldquo;Reveal code&rdquo; on the first code below and copy it.</li>
                    <li>
                      Buy the gift through MyRegistry, so it ships to the charity and comes off the list.
                    </li>
                    <li>Paste the code at the store&rsquo;s checkout. If it fails, try the next one.</li>
                  </ol>
                  {item.purchaseUrl && (
                    <a
                      href={item.purchaseUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 hover:border-[var(--season-deep)]"
                    >
                      Buy on MyRegistry
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}

              {hiddenOffers > 0 && (
                <div className="text-[11px] text-stone-500">
                  {hiddenOffers} more code{hiddenOffers > 1 ? "s" : ""} hidden because{" "}
                  {hiddenOffers > 1 ? "they are" : "it is"} stale (&gt;30d), unproven, or failed checkout tests.
                </div>
              )}

              {shownOffers.length > 0 ? (
                <div className="space-y-2">
                  {shownOffers.map((offer, offerIndex) => {
                    const ratePct =
                      typeof offer.success_rate === "number"
                        ? Math.round(offer.success_rate * 100)
                        : null;
                    const reliable = isOfferReliable(offer);
                    const lowSample =
                      typeof offer.attempts === "number" && offer.attempts < 3;
                    const roundedDays =
                      typeof offer.days_since_last_success === "number"
                        ? Math.round(offer.days_since_last_success)
                        : null;
                    const reportState = reportedCodes[offer.code_ref];
                    return (
                      <div
                        key={offer.code_ref}
                        className="rounded-xl border border-stone-200 bg-white p-3"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`inline-block h-2 w-2 rounded-full ${
                                  reliable ? "bg-emerald-500" : "bg-amber-400"
                                }`}
                              />
                              {offerIndex === 0 && shownOffers.length > 1 && reliable && (
                                <span className="rounded bg-[var(--season-deep)] px-1.5 py-0.5 text-[10px] font-semibold text-white">
                                  Best bet
                                </span>
                              )}
                              <span className="text-xs font-bold text-stone-900">
                                {offer.title}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[11px] text-stone-500">
                              <span
                                className={`rounded px-1.5 py-0.5 font-semibold ${
                                  reliable
                                    ? "bg-emerald-50 text-emerald-700"
                                    : "bg-amber-50 text-amber-800"
                                }`}
                              >
                                {lowSample
                                  ? `Low sample (${offer.attempts} ${offer.attempts === 1 ? "test" : "tests"})`
                                  : reliable
                                  ? `Worked in ${ratePct ?? "?"}% of tests`
                                  : `Hit-or-miss · ${ratePct ?? "?"}% worked`}
                              </span>
                              <span
                                className={`rounded px-1.5 py-0.5 font-medium ${
                                  offer.storewide
                                    ? "bg-stone-100 text-stone-700"
                                    : "bg-amber-50/80 text-amber-900"
                                }`}
                              >
                                {offer.storewide ? "Storewide" : "Select items only"}
                              </span>
                              {typeof offer.attempts === "number" && !lowSample && (
                                <span>{offer.attempts} checkout tests</span>
                              )}
                              {roundedDays !== null && (
                                <span>
                                  Worked{" "}
                                  {roundedDays === 0 ? "today" : `${roundedDays}d ago`}
                                </span>
                              )}
                              {offer.last_verified_at && (
                                <span>
                                  Last verified {formatDate(offer.last_verified_at)}
                                </span>
                              )}
                              {formatFutureEndsOn(offer.ends_on) && (
                                <span className="rounded bg-amber-50 px-1.5 py-0.5 font-semibold text-amber-800">
                                  {formatFutureEndsOn(offer.ends_on)}
                                </span>
                              )}
                            </div>
                          </div>

                          {offer.reveal_url && (
                            <a
                              href={offer.reveal_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--season-deep)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-900"
                            >
                              Reveal code
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </div>

                        <div className="mt-2.5 flex items-center justify-between border-t border-stone-100 pt-2 text-[11px] text-stone-500">
                          <span>{reportState === "error" ? "Report unconfirmed" : "Did it work at checkout?"}</span>
                          {reportState === "worked" || reportState === "failed" ? (
                            <span className="font-semibold text-emerald-700">
                              Thanks, reported to SimplyCodes
                            </span>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <button
                                onClick={() =>
                                  handleReportOutcome(offer.code_ref, "worked")
                                }
                                disabled={reportState === "sending"}
                                className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-2 py-0.5 text-stone-700 hover:border-emerald-400 hover:text-emerald-700"
                              >
                                <ThumbsUp className="h-3 w-3" />
                                Worked
                              </button>
                              <button
                                onClick={() =>
                                  handleReportOutcome(offer.code_ref, "failed")
                                }
                                disabled={reportState === "sending"}
                                className="inline-flex items-center gap-1 rounded-md border border-stone-200 px-2 py-0.5 text-stone-700 hover:border-rose-400 hover:text-rose-700"
                              >
                                <ThumbsDown className="h-3 w-3" />
                                Failed
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  <strong>{checkout.status === "error" ? "SimplyCodes verification unavailable." : "No proven codes for this store today."}</strong>{" "}
                  {checkout.refusal
                    ? `(${checkout.refusal})`
                    : "We would rather show nothing than a code that fails at checkout."}
                  {checkout.checkoutLink && (
                    <a
                      href={checkout.checkoutLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-2 inline-flex items-center gap-1 font-semibold text-emerald-900 underline"
                    >
                      View SimplyCodes store page
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              )}

              <details className="rounded-xl border border-stone-200 bg-white p-3">
                <summary className="cursor-pointer text-xs font-semibold text-stone-700">
                  More: test your own code, and what SimplyCodes says
                </summary>
                {checkout.capsule && (
                  <p className="mt-2.5 text-xs leading-relaxed text-stone-600">{checkout.capsule}</p>
                )}
              <div className="mt-2.5">
                <form
                  onSubmit={handleVerifyPromoCode}
                  className="flex flex-wrap items-center gap-2"
                >
                  <input
                    type="text"
                    value={promoInput}
                    onChange={(e) => setPromoInput(e.target.value)}
                    placeholder={`Have a code for ${item.merchant}? Test it`}
                    className="min-w-[180px] flex-1 rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs focus:border-emerald-600 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={verifyingCode || !promoInput.trim()}
                    className="inline-flex items-center gap-1 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
                  >
                    {verifyingCode ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3 w-3" />
                    )}
                    Test code
                  </button>
                </form>

                {verifyCodeResult && (
                  <div className="mt-2 rounded-lg bg-stone-50 p-2.5 text-xs text-stone-700">
                    <span
                      className={`mr-1.5 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                        verifyCodeResult.verdict === "VERIFIED_OK"
                          ? "bg-emerald-100 text-emerald-800"
                          : "bg-amber-100 text-amber-900"
                      }`}
                    >
                      {verifyCodeResult.verdict || verifyCodeResult.status}
                    </span>
                    {verifyCodeResult.capsule || verifyCodeResult.refusal}
                  </div>
                )}
              </div>
              </details>

              <p className="text-[10px] text-stone-500">
                {checkout.attributionNote}
              </p>
            </div>
          ) : null}
        </div>
      )}

      {/* Expandable Panel: Gemini Live Price Search */}
      {activeTab === "price" && (
        <div className="border-t border-stone-200 bg-stone-50 px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-stone-900">
              Price check · web search
            </div>
            {priceData?.modelUsed && (
              <span className="rounded-full bg-amber-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-900">
                {priceData.modelUsed}
              </span>
            )}
          </div>
          {loadingPrice ? (
            <div className="mt-2.5 flex items-center gap-2 text-xs text-amber-800">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching current prices
            </div>
          ) : priceData?.available && priceData.reportedPrice && priceData.sources?.length ? (
            <div className="mt-2.5 space-y-2 text-xs text-stone-800">
              <p className="font-semibold">Search result · {priceData.reportedPrice}</p>
              <p>Not verified at checkout. Confirm the item and current price with the store.</p>
              {priceData.sources && priceData.sources.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {priceData.sources.map((s) => (
                    <a
                      key={s.url}
                      href={s.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-white px-2.5 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
                    >
                      {s.title}
                      <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="mt-2 text-xs leading-relaxed text-amber-900/90">
              {priceData?.notice ||
                "Live price verification is unavailable. Check the store directly."}
              {item.estimatedPrice > 0 && (
                <span className="mt-1 block">Gift list estimate · ${item.estimatedPrice} (unverified)</span>
              )}
            </p>
          )}
        </div>
      )}
    </article>
  );
}
