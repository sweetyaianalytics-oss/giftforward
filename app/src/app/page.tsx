"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bell,
  BellRing,
  CalendarPlus,
  Clock,
  Gift,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  TrendingUp,
  X,
} from "lucide-react";
import { McpTraceDrawer } from "@/components/McpTraceDrawer";
import { RegistryCard } from "@/components/RegistryCard";
import SeasonBar from "@/components/SeasonBar";
import { safeReadJson } from "@/lib/http";
import {
  INITIAL_REGISTRY_ITEMS,
  QUICK_ADD_PRESETS,
} from "@/lib/registry-seed";
import {
  computeReminderSchedule,
  downloadWatchlistReminderIcs,
  evaluateGiftValue,
  isStaleTimestamp,
} from "@/lib/value-signal";
import type {
  ClaimsState,
  CheckoutResolveData,
  McpTraceEntry,
  MerchantVerificationData,
  SimplyCodesOffer,
  MyRegistryInfo,
  MyRegistrySearchResult,
  RegistryItem,
} from "@/lib/types";

const DEFAULT_REGISTRY_ID = 379873; // Children's Action Network SantaCAN (LA)

interface StoreCode {
  percent: number;
  /** False when the percent code is listed by SimplyCodes but has not passed its tests yet. */
  percentProven: boolean;
  dollarsOff: number;
  minOrder: number;
}

interface BudgetPick {
  id: string;
  merchant: string;
  title: string;
  listed: number;
  percent: number;
  after: number;
}

interface BudgetPlan {
  budget: number;
  picks: BudgetPick[];
  listedTotal: number;
  afterTotal: number;
  extras: Array<{ merchant: string; dollarsOff: number; minOrder: number }>;
  unproven: string[];
}

function money(n: number): string {
  const fixed = n.toFixed(2);
  return "$" + (fixed.endsWith(".00") ? fixed.slice(0, -3) : fixed);
}

// Picks the set of gifts with the highest listed value whose cost, after any
// proven storewide code, fits the budget. Costs are rounded up to 10 cents so
// the plan never goes over.
function planBudget(
  items: RegistryItem[],
  percents: Record<string, number>,
  budget: number
): BudgetPlan {
  const cap = Math.round(budget * 10);
  const cands = items
    .map((i) => {
      const percent = percents[i.merchant] ?? 0;
      const after = i.estimatedPrice * (1 - percent / 100);
      return {
        id: i.id,
        merchant: i.merchant,
        title: i.title,
        listed: i.estimatedPrice,
        percent,
        after,
        cost: Math.max(1, Math.ceil(after * 10 - 1e-9)),
      };
    })
    .filter((c) => c.cost <= cap)
    .slice(0, 80);
  const best = new Float64Array(cap + 1);
  const taken = cands.map(() => new Uint8Array(cap + 1));
  cands.forEach((c, idx) => {
    for (let w = cap; w >= c.cost; w--) {
      const v = best[w - c.cost] + c.listed;
      if (v > best[w] + 1e-9) {
        best[w] = v;
        taken[idx][w] = 1;
      }
    }
  });
  const picks: BudgetPick[] = [];
  let w = cap;
  for (let idx = cands.length - 1; idx >= 0; idx--) {
    if (taken[idx][w]) {
      const { id, merchant, title, listed, percent, after } = cands[idx];
      picks.push({ id, merchant, title, listed, percent, after });
      w -= cands[idx].cost;
    }
  }
  picks.sort((a, b) => b.listed - a.listed);
  return {
    budget,
    picks,
    listedTotal: picks.reduce((sum, p) => sum + p.listed, 0),
    afterTotal: picks.reduce((sum, p) => sum + p.after, 0),
    extras: [],
    unproven: [],
  };
}

export default function HomePage() {
  const [sourceMode, setSourceMode] = useState<"myregistry" | "curated">(
    "myregistry"
  );

  // Live MyRegistry state
  const [registryId, setRegistryId] = useState<number>(DEFAULT_REGISTRY_ID);
  const [registryInfo, setRegistryInfo] = useState<MyRegistryInfo | null>(null);
  const [myRegistryItems, setMyRegistryItems] = useState<RegistryItem[]>([]);
  const [loadingRegistry, setLoadingRegistry] = useState(true);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [coveredOnly, setCoveredOnly] = useState(true);

  // MyRegistry search state
  const [searchQuery, setSearchQuery] = useState("");
  const [searchingRegistries, setSearchingRegistries] = useState(false);
  const [searchResults, setSearchResults] = useState<MyRegistrySearchResult[]>(
    []
  );

  // Curated kids giving tree state
  const [curatedItems, setCuratedItems] = useState<RegistryItem[]>(
    INITIAL_REGISTRY_ITEMS.map((item) => ({
      ...item,
      source: "curated",
      axiomsCovered: Boolean(item.categorySlug),
    }))
  );

  // Shared merchant verifications & MCP trace log
  const [verifications, setVerifications] = useState<
    Record<string, MerchantVerificationData>
  >({});
  const [scanningMerchants, setScanningMerchants] = useState<
    Record<string, boolean>
  >({});
  const scannedRef = useRef<Set<string>>(new Set());
  const [traces, setTraces] = useState<McpTraceEntry[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showRest, setShowRest] = useState(false);

  // Shared gift claims (sign-in + claims store). Without them the Claim button is a local toggle.
  const [claims, setClaims] = useState<ClaimsState>({
    configured: false,
    viewer: null,
    claims: {},
    maxPerPerson: 5,
  });
  const [claimBusy, setClaimBusy] = useState<Record<string, boolean>>({});
  const [claimErrors, setClaimErrors] = useState<Record<string, string>>({});
  const [loadedRegistry, setLoadedRegistry] = useState<number | null>(null);
  const [claimsUnavailable, setClaimsUnavailable] = useState(false);
  const claimsLoaded = loadedRegistry === registryId;
  const [signInFailed, setSignInFailed] = useState(false);
  const claimsSeq = useRef(0);

  const loadClaims = useCallback(async (id: number) => {
    // Only the newest request may update the screen.
    const seq = ++claimsSeq.current;
    try {
      const res = await fetch(`/api/claims?registryId=${id}`, { cache: "no-store" });
      if (!res.ok) throw new Error("Claim lookup failed");
      const json = await safeReadJson<ClaimsState>(res);
      if (typeof json?.configured !== "boolean" || !json.claims ||
          typeof json.claims !== "object" || Array.isArray(json.claims)) {
        throw new Error("Invalid claim lookup");
      }
      if (seq === claimsSeq.current) {
        setClaims(json as ClaimsState);
        setLoadedRegistry(id);
        setClaimsUnavailable(false);
      }
    } catch {
      // Keep the signed-in viewer, but don't offer a claim based on stale data.
      if (seq === claimsSeq.current) setClaimsUnavailable(true);
    }
  }, []);

  const sharedClaiming = claimsLoaded && claims.configured;

  useEffect(() => {
    void loadClaims(registryId);
  }, [registryId, loadClaims]);
  useEffect(() => {
    if ((!sharedClaiming && !claimsUnavailable) || sourceMode !== "myregistry") return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loadClaims(registryId);
    }, 15000);
    return () => clearInterval(timer);
  }, [sharedClaiming, claimsUnavailable, sourceMode, registryId, loadClaims]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("signin") !== "failed") return;
    setSignInFailed(true);
    url.searchParams.delete("signin");
    window.history.replaceState(null, "", url.pathname + url.search);
  }, []);

  const changeClaim = useCallback(
    async (item: RegistryItem, method: "POST" | "DELETE") => {
      if (!item.giftId) return;
      const giftId = item.giftId;
      const id = registryId;
      setClaimBusy((prev) => ({ ...prev, [giftId]: true }));
      setClaimErrors((prev) => ({ ...prev, [giftId]: "" }));
      try {
        const res = await fetch("/api/claims", {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ registryId: id, giftId }),
        });
        const json = await res.json().catch(() => ({}));
        if (res.status === 401) {
          window.location.href = "/sign-in";
          return;
        }
        if (!res.ok || (method === "POST" ? json?.claim?.mine !== true : json?.released !== true)) {
          setClaimErrors((prev) => ({
            ...prev,
            [giftId]: json?.error || "Could not confirm the change. Check the gift's current status.",
          }));
          setTimeout(() => setClaimErrors((prev) => ({ ...prev, [giftId]: "" })), 8000);
        }
      } catch {
        setClaimErrors((prev) => ({
          ...prev,
          [giftId]: "Could not reach the site. Check your connection and try again.",
        }));
      } finally {
        await loadClaims(id);
        setClaimBusy((prev) => ({ ...prev, [giftId]: false }));
      }
    },
    [registryId, loadClaims]
  );

  const claimingFor = (item: RegistryItem) =>
    item.source !== "myregistry" || !item.giftId || (claimsLoaded && !claims.configured && !claimsUnavailable)
      ? undefined
      : {
          loading: !claimsLoaded || claimsUnavailable,
          signedIn: Boolean(claims.viewer),
          claim: claimsLoaded && !claimsUnavailable ? claims.claims[item.giftId] : undefined,
          busy: Boolean(claimBusy[item.giftId]),
          error: claimErrors[item.giftId] || undefined,
          onClaim: () => void changeClaim(item, "POST"),
          onRelease: () => void changeClaim(item, "DELETE"),
        };

  // Budget planner
  const [budgetInput, setBudgetInput] = useState("250");
  const [planning, setPlanning] = useState(false);
  const [plan, setPlan] = useState<BudgetPlan | null>(null);
  const storeCodesRef = useRef<Record<string, StoreCode>>({});

  // Watchlist & Buy Now / Watch Later value filter
  const [watchedIds, setWatchedIds] = useState<string[]>([]);
  const [checkoutsByMerchant, setCheckoutsByMerchant] = useState<
    Record<string, CheckoutResolveData>
  >({});
  const [valueFilter, setValueFilter] = useState<
    "all" | "buy_now" | "watch_later" | "watching"
  >("all");

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("buyorbye-watchlist");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          setWatchedIds(parsed.filter((v): v is string => typeof v === "string"));
        }
      }
    } catch {
      // ignore invalid localStorage data
    }
  }, []);

  const handleToggleWatch = useCallback((id: string) => {
    setWatchedIds((prev) => {
      const next = prev.includes(id)
        ? prev.filter((itemId) => itemId !== id)
        : [id, ...prev];
      try {
        window.localStorage.setItem("buyorbye-watchlist", JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const handleCheckoutLoaded = useCallback(
    (merchant: string, data: CheckoutResolveData) => {
      setCheckoutsByMerchant((prev) => ({ ...prev, [merchant]: data }));
    },
    []
  );


  // Live custom wish intake bar
  const [wishInput, setWishInput] = useState("");
  const [addingWish, setAddingWish] = useState(false);

  const pushTraces = useCallback((incoming: McpTraceEntry[]) => {
    setTraces((prev) => {
      // Cached responses and shared requests can deliver the same call more than once.
      const seen = new Set(prev.map((trace) => trace.id));
      const fresh = incoming.filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      return fresh.length ? [...fresh.reverse(), ...prev] : prev;
    });
  }, []);

  const pushTrace = useCallback(
    (trace: McpTraceEntry) => pushTraces([trace]),
    [pushTraces]
  );

  const verifyMerchant = useCallback(
    async (merchant: string, forceRefresh = false) => {
      if (!merchant || merchant === "unknown") return;
      if (!forceRefresh && scannedRef.current.has(merchant)) return;
      scannedRef.current.add(merchant);
      setScanningMerchants((prev) => ({ ...prev, [merchant]: true }));
      try {
        const res = await fetch("/api/mcp/verify-merchant", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ merchant, forceRefresh }),
        });
        const json = await safeReadJson<{
          trace?: McpTraceEntry;
          data?: MerchantVerificationData;
          error?: string;
        }>(res);
        if (json.trace) pushTrace(json.trace);
        const verificationData = json.data;
        if (verificationData) {
          setVerifications((prev) => ({ ...prev, [merchant]: verificationData }));
        }
      } catch (e) {
        setVerifications((prev) => ({
          ...prev,
          [merchant]: {
            status: "error",
            capsule: e instanceof Error ? e.message : "Scan failed",
          },
        }));
      } finally {
        setScanningMerchants((prev) => ({ ...prev, [merchant]: false }));
      }
    },
    [pushTrace]
  );

  const loadMyRegistry = useCallback(
    async (id: number) => {
      setLoadingRegistry(true);
      setRegistryError(null);
      try {
        const res = await fetch(`/api/myregistry/list?registryId=${id}`);
        const json = await safeReadJson<{
          registry?: MyRegistryInfo;
          items?: RegistryItem[];
          traces?: McpTraceEntry[];
          error?: string;
        }>(res);
        if (!res.ok) {
          throw new Error(json.error || `HTTP ${res.status}`);
        }
        if (Array.isArray(json.traces)) pushTraces(json.traces);
        setRegistryInfo(json.registry || null);
        setMyRegistryItems(json.items || []);
        setRegistryId(id);
      } catch (e) {
        setRegistryError(
          e instanceof Error ? e.message : "Failed to load MyRegistry list"
        );
      } finally {
        setLoadingRegistry(false);
      }
    },
    [pushTraces]
  );

  // Load live SantaCAN MyRegistry list on mount
  // A link such as /?registry=3516582 opens the site on that list instead.
  useEffect(() => {
    const fromLink = Number(new URLSearchParams(window.location.search).get("registry"));
    const id = Number.isInteger(fromLink) && fromLink > 0 ? fromLink : DEFAULT_REGISTRY_ID;
    void loadMyRegistry(id);
  }, [loadMyRegistry]);

  const activeItems = useMemo(() => {
    if (sourceMode === "curated") return curatedItems;
    if (coveredOnly) {
      const covered = myRegistryItems.filter((i) => i.axiomsCovered);
      return covered.length > 0 ? covered : myRegistryItems;
    }
    return myRegistryItems;
  }, [sourceMode, curatedItems, myRegistryItems, coveredOnly]);

  // Auto-scan visible stores via FREE get_merchant_verification (0 promo-cap spend)
  useEffect(() => {
    const uniqueMerchants = Array.from(
      new Set(activeItems.map((i) => i.merchant))
    ).slice(0, 40);
    uniqueMerchants.forEach((m) => {
      void verifyMerchant(m);
    });
  }, [activeItems, verifyMerchant]);

  const stats = useMemo(() => {
    const claimedItems = activeItems.filter((i) => i.claimed);
    const claimedTotal = claimedItems.reduce(
      (sum, i) => sum + i.estimatedPrice,
      0
    );
    const uniqueMerchants = Array.from(
      new Set(activeItems.map((i) => i.merchant))
    );
    const verifiedStores = uniqueMerchants.filter(
      (m) => verifications[m]?.verdict === "VERIFIED_OK"
    ).length;
    const totalWorkingCodes = uniqueMerchants.reduce(
      (sum, m) => sum + (verifications[m]?.workingCount ?? 0),
      0
    );
    return {
      claimedCount: claimedItems.length,
      claimedTotal,
      verifiedStores,
      totalWorkingCodes,
    };
  }, [activeItems, verifications]);

  // Gifts whose store has codes SimplyCodes has proven lead the list. The rest
  // stay one click away, so nothing is hidden, only moved out of the way.
  const { provenItems, otherItems, checkingStores } = useMemo(() => {
    if (sourceMode !== "myregistry") {
      return { provenItems: activeItems, otherItems: [], checkingStores: false };
    }
    const hasProvenCodes = (merchant: string) => {
      const v = verifications[merchant];
      return (
        v?.verdict === "VERIFIED_OK" &&
        (v.workingCount ?? 0) > 0 &&
        !isStaleTimestamp(v.lastVerifiedAt)
      );
    };
    const proven = activeItems.filter((i) => hasProvenCodes(i.merchant));
    const others = activeItems.filter((i) => !hasProvenCodes(i.merchant));
    const checking = activeItems.some(
      (i) => !verifications[i.merchant] && i.merchant !== "unknown"
    );
    return { provenItems: proven, otherItems: others, checkingStores: checking };
  }, [sourceMode, activeItems, verifications]);
  const noneProven = provenItems.length === 0 && !checkingStores;
  const planIds = plan ? new Set(plan.picks.map((p) => p.id)) : null;
  const mainItems = planIds
    ? activeItems.filter((i) => planIds.has(i.id))
    : noneProven
    ? activeItems
    : provenItems;
  const restItems = planIds || noneProven ? [] : otherItems;

  // One code lookup per store, remembered for the session, never one per gift.
  // Skip stores where the free verify-merchant scan already confirmed no working codes.
  async function bestStoreCode(merchant: string): Promise<StoreCode> {
    if (merchant in storeCodesRef.current) return storeCodesRef.current[merchant];
    const best: StoreCode = { percent: 0, percentProven: false, dollarsOff: 0, minOrder: 0 };
    const v = verifications[merchant];
    if (
      !merchant ||
      merchant === "unknown" ||
      v?.verdict === "CONFIDENT_NO" ||
      (v?.verdict === "VERIFIED_OK" && (v.workingCount ?? 0) === 0)
    ) {
      storeCodesRef.current[merchant] = best;
      return best;
    }
    try {
      const res = await fetch("/api/mcp/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ merchant, limit: 4 }),
      });
      const json = await safeReadJson<{
        trace?: McpTraceEntry;
        data?: CheckoutResolveData;
      }>(res);
      if (json.trace) pushTrace(json.trace);
      const offers: SimplyCodesOffer[] = json.data?.offers ?? [];
      for (const o of offers) {
        // Only a code that covers the whole store can be applied to any gift.
        if (o.storewide !== true || o.status === "red") continue;
        const proven = o.verified === true || o.status === "green";
        const reliable = typeof o.success_rate === "number" && o.success_rate >= 0.5;
        const pct = Number(o.percent_off);
        // A percent code counts unless its tests have all failed. One that has
        // not passed yet is counted but labelled as not yet proven.
        if (pct > 0 && pct < 100 && o.success_rate !== 0) {
          const isProven = proven && reliable;
          if (
            (isProven && !best.percentProven) ||
            (isProven === best.percentProven && pct > best.percent)
          ) {
            best.percent = pct;
            best.percentProven = isProven;
          }
        }
        // Dollar-off codes are only offered when proven and reliable.
        if (!proven || !reliable) continue;
        const dollars = Number((o as { amount_off?: number }).amount_off) / 100;
        if (dollars > 0 && dollars > best.dollarsOff) {
          const min = /minimum order:?\s*\$(\d+(?:\.\d+)?)/i.exec(o.title || "");
          best.dollarsOff = dollars;
          best.minOrder = min ? Number(min[1]) : 0;
        }
      }
      if (res.ok) storeCodesRef.current[merchant] = best;
    } catch {
      // No code counted for this store.
    }
    return best;
  }

  async function handlePlanBudget(e: React.FormEvent) {
    e.preventDefault();
    const budget = Math.min(Math.max(Math.floor(Number(budgetInput) || 0), 0), 5000);
    if (budget <= 0) return;
    setPlanning(true);
    try {
      const pool = provenItems.length > 0 ? provenItems : activeItems;
      const candidates = pool.filter(
        (i) =>
          !i.claimed &&
          i.estimatedPrice > 0 &&
          !(sharedClaiming && i.giftId && claims.claims[i.giftId])
      );
      const stores = Array.from(new Set(provenItems.map((i) => i.merchant))).slice(0, 8);
      const percents: Record<string, number> = {};
      const codes: Record<string, StoreCode> = {};
      await Promise.all(
        stores.map(async (m) => {
          codes[m] = await bestStoreCode(m);
          percents[m] = codes[m].percent;
        })
      );
      const next = planBudget(candidates, percents, budget);
      // Dollar-off codes apply once per order, so they are offered as an
      // extra to try and are not counted in the totals.
      const byStore: Record<string, number> = {};
      for (const p of next.picks) byStore[p.merchant] = (byStore[p.merchant] ?? 0) + p.after;
      next.unproven = stores.filter((m) => codes[m].percent > 0 && !codes[m].percentProven);
      next.extras = Object.entries(byStore)
        .filter(([m, subtotal]) => {
          const c = codes[m];
          return c && c.dollarsOff > 0 && subtotal >= c.minOrder && c.dollarsOff < subtotal;
        })
        .map(([m]) => ({ merchant: m, dollarsOff: codes[m].dollarsOff, minOrder: codes[m].minOrder }));
      setPlan(next);
    } finally {
      setPlanning(false);
    }
  }

  const valueSummary = useMemo(() => {
    const watchedSet = new Set(watchedIds);
    let buyNowCount = 0;
    let watchLaterCount = 0;
    const watchedItems: RegistryItem[] = [];

    for (const item of activeItems) {
      const signal = evaluateGiftValue(
        verifications[item.merchant],
        checkoutsByMerchant[item.merchant]
      );
      if (signal.status === "buy_now") buyNowCount += 1;
      else if (signal.status === "watch_later") watchLaterCount += 1;
      if (watchedSet.has(item.id)) watchedItems.push(item);
    }

    const measuredTtls = watchedItems
      .map((i) => verifications[i.merchant]?.ttlSeconds)
      .filter((v): v is number => typeof v === "number" && v > 0);
    const minTtl = measuredTtls.length > 0 ? Math.min(...measuredTtls) : null;
    const { reasonLabel: reminderTimingLabel } = computeReminderSchedule(minTtl);

    return {
      buyNowCount,
      watchLaterCount,
      watchingCount: watchedItems.length,
      watchedItems,
      reminderTimingLabel,
    };
  }, [activeItems, watchedIds, verifications, checkoutsByMerchant]);

  const filteredItems = useMemo(() => {
    if (valueFilter === "all") return null;
    if (valueFilter === "watching") {
      const watchedSet = new Set(watchedIds);
      return activeItems.filter((i) => watchedSet.has(i.id));
    }
    return activeItems.filter((i) => {
      const signal = evaluateGiftValue(
        verifications[i.merchant],
        checkoutsByMerchant[i.merchant]
      );
      return signal.status === valueFilter;
    });
  }, [activeItems, valueFilter, watchedIds, verifications, checkoutsByMerchant]);

  function handleToggleClaim(id: string) {
    if (sourceMode === "curated") {
      setCuratedItems((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, claimed: !item.claimed } : item
        )
      );
    } else {
      setMyRegistryItems((prev) =>
        prev.map((item) =>
          item.id === id ? { ...item, claimed: !item.claimed } : item
        )
      );
    }
  }

  async function handleSearchRegistries(e: React.FormEvent) {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    setSearchingRegistries(true);
    setSearchResults([]);
    try {
      const res = await fetch(
        `/api/myregistry/search?q=${encodeURIComponent(searchQuery.trim())}`
      );
      const json = await safeReadJson<{
        trace?: McpTraceEntry;
        results?: MyRegistrySearchResult[];
      }>(res);
      if (json.trace) pushTrace(json.trace);
      setSearchResults(json.results || []);
    } finally {
      setSearchingRegistries(false);
    }
  }

  async function handleAddCustomWish(e: React.FormEvent) {
    e.preventDefault();
    if (!wishInput.trim()) return;
    setAddingWish(true);
    try {
      const res = await fetch("/api/gemini/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "parse_wish",
          rawInput: wishInput.trim(),
        }),
      });
      const json = await safeReadJson<{
        traces?: McpTraceEntry[];
        item?: Omit<RegistryItem, "id" | "source" | "priority" | "claimed" | "axiomsCovered">;
      }>(res);
      if (json.traces) pushTraces(json.traces);
      if (json.item) {
        const newItem: RegistryItem = {
          id: `wish-${Date.now()}`,
          source: "curated",
          priority: "standard",
          claimed: false,
          axiomsCovered: Boolean(json.item.categorySlug),
          ...json.item,
        };
        setCuratedItems((prev) => [newItem, ...prev]);
        setSourceMode("curated");
        setWishInput("");
        void verifyMerchant(newItem.merchant, true);
      }
    } finally {
      setAddingWish(false);
    }
  }

  function handleQuickPreset(preset: (typeof QUICK_ADD_PRESETS)[number]) {
    const newItem: RegistryItem = {
      id: `wish-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      source: "curated",
      childName: preset.childName,
      ageGroup: preset.ageGroup,
      wishNote: preset.wishNote,
      title: preset.title,
      merchant: preset.merchant,
      merchantDisplay: preset.merchantDisplay,
      topicQuery: preset.title,
      consultQuestion: `durability, gift value, and hype traps for ${preset.title}`,
      estimatedPrice: preset.estimatedPrice,
      priority: "standard",
      claimed: false,
      tag: "Live Added",
    };
    setCuratedItems((prev) => [newItem, ...prev]);
    setSourceMode("curated");
    void verifyMerchant(newItem.merchant, true);
  }

  const liveMcpCount = traces.filter((t) => !t.cached && !t.local).length;

  return (
    <div className="min-h-screen pb-20">
      <header className="sticky top-0 z-30 border-b border-stone-200/80 bg-[var(--season-paper)]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--season-deep)]">
              <Gift className="h-5 w-5 text-[var(--season-gold)]" />
            </span>
            <span className="season-display text-xl text-stone-900">GiftForward</span>
          </div>
          <div className="flex items-center gap-2">
            {sharedClaiming &&
              (claims.viewer ? (
                <form action="/sign-out" method="post" className="flex items-center gap-2">
                  <span className="hidden text-xs text-stone-600 sm:inline">
                    Signed in as <strong className="text-stone-900">{claims.viewer.displayName}</strong>
                  </span>
                  <button
                    type="submit"
                    className="rounded-xl border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                  >
                    Sign out
                  </button>
                </form>
              ) : (
                <a
                  href="/sign-in"
                  className="whitespace-nowrap rounded-xl bg-[var(--season-deep)] px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90"
                >
                  Sign in<span className="hidden sm:inline">&nbsp;or sign up</span>
                </a>
              ))}
          <button
            onClick={() => setDrawerOpen(true)}
            className="inline-flex items-center whitespace-nowrap gap-2 rounded-xl border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50"
            title="Every live call this page has made to MyRegistry, Axioms and SimplyCodes"
          >
            <Activity className="h-3.5 w-3.5" />
            Live proof
            <span className="rounded-full bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] text-stone-700">
              {liveMcpCount}
            </span>
          </button>
          </div>
        </div>
      </header>

      <SeasonBar />

      {claimsUnavailable && sourceMode === "myregistry" && (
        <div role="alert" className="mx-auto mt-3 max-w-5xl rounded-xl bg-amber-50 px-5 py-3 text-sm text-amber-950">
          We can’t check reservations right now. Claiming is paused while we retry.{" "}
          <button onClick={() => void loadClaims(registryId)} className="font-semibold underline">
            Check again
          </button>
        </div>
      )}

      {signInFailed && (
        <div role="alert" className="mx-auto mt-3 flex max-w-5xl items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-950 sm:px-6">
          <span>Sign-in did not finish, so nothing was claimed. Please try again.</span>
          <button onClick={() => setSignInFailed(false)} className="text-xs font-semibold underline">
            Dismiss
          </button>
        </div>
      )}

      <main className="mx-auto max-w-5xl px-4 pt-6 sm:px-6">
        <section className="season-hero rounded-3xl px-6 py-8 text-white sm:px-10 sm:py-10">
          <h1 className="season-display text-[30px] leading-[1.12] sm:text-[42px]">
            Give smarter. Make every gift count.
          </h1>
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-white/85">
            Pick a wish from a real charity list. For each gift we show what the research says, and
            only the promo codes that have been proven to work.
          </p>
          <p className="mt-5 text-sm text-white/80">
            <span className="font-semibold text-white">
              {sourceMode === "myregistry"
                ? registryInfo?.title || "Children\u2019s Action Network SantaCAN"
                : "Demo wishes"}
            </span>
            {sourceMode === "myregistry" && registryInfo?.city ? `, ${registryInfo.city}` : ""}
            {!(sourceMode === "myregistry" && loadingRegistry) && (
              <>
                {" · "}
                {activeItems.length} {activeItems.length === 1 ? "gift" : "gifts"}
                {stats.verifiedStores > 0 &&
                  ` · ${stats.verifiedStores} ${stats.verifiedStores === 1 ? "store" : "stores"} with proven codes`}
              </>
            )}
          </p>
        </section>

        <section className="mt-5">
          {sourceMode === "myregistry" ? (
            <>
              <form onSubmit={handleSearchRegistries} className="flex flex-col gap-2 sm:flex-row">
                <label htmlFor="registry-search" className="sr-only">
                  Find another charity gift list
                </label>
                <input
                  id="registry-search"
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Find another charity gift list, for example Toy Drive"
                  className="flex-1 rounded-xl border border-stone-300 bg-white px-3.5 py-2.5 text-sm focus:border-[var(--season-deep)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={searchingRegistries || !searchQuery.trim()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--season-deep)] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[var(--season-deeper)] disabled:opacity-50"
                >
                  {searchingRegistries ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Search className="h-4 w-4" />
                  )}
                  Search lists
                </button>
              </form>

              {searchResults.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {searchResults.map((r) => (
                    <button
                      key={r.registryId}
                      onClick={() => {
                        setSearchResults([]);
                        void loadMyRegistry(r.registryId);
                      }}
                      className="rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-left text-xs hover:border-[var(--season-deep)]"
                    >
                      <span className="font-bold text-stone-900">
                        {[r.firstName, r.lastName].filter(Boolean).join(" ") ||
                          `List #${r.registryId}`}
                      </span>
                      {r.city && <span className="ml-1.5 text-stone-500">{r.city}, {r.state}</span>}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <form onSubmit={handleAddCustomWish} className="flex flex-col gap-2 sm:flex-row">
                <label htmlFor="wish-input" className="sr-only">
                  Add a wish
                </label>
                <input
                  id="wish-input"
                  type="text"
                  value={wishInput}
                  onChange={(e) => setWishInput(e.target.value)}
                  placeholder="Add a wish, for example Nintendo Switch Lite at gamestop.com"
                  className="flex-1 rounded-xl border border-stone-300 bg-white px-3.5 py-2.5 text-sm focus:border-[var(--season-deep)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={addingWish || !wishInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--season-deep)] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[var(--season-deeper)] disabled:opacity-50"
                >
                  {addingWish ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                  Add wish
                </button>
              </form>
              <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                {QUICK_ADD_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => handleQuickPreset(preset)}
                    className="rounded-full border border-stone-200 bg-white px-3 py-1 font-medium text-stone-700 hover:border-[var(--season-deep)]"
                  >
                    + {preset.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </section>

        {sourceMode === "myregistry" && !loadingRegistry && !registryError && (
          <section className="mt-4 rounded-2xl border border-stone-200 bg-white p-4 sm:p-5">
            <form onSubmit={handlePlanBudget} className="flex flex-wrap items-center gap-3">
              <label htmlFor="budget" className="text-sm font-semibold text-stone-900">
                My budget
              </label>
              <div className="flex items-center rounded-xl border border-stone-300 bg-white px-3 focus-within:border-[var(--season-deep)]">
                <span className="text-sm text-stone-500">$</span>
                <input
                  id="budget"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={5000}
                  value={budgetInput}
                  onChange={(e) => setBudgetInput(e.target.value)}
                  className="w-24 bg-transparent px-1.5 py-2 text-sm text-stone-900 outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={planning || checkingStores}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--season-deep)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                {planning && <Loader2 className="h-4 w-4 animate-spin" />}
                {planning ? "Picking gifts" : "Make my budget go furthest"}
              </button>
              {plan && (
                <button
                  type="button"
                  onClick={() => setPlan(null)}
                  className="text-sm font-medium text-stone-600 underline decoration-stone-300 underline-offset-4 hover:text-stone-900"
                >
                  Back to the full list
                </button>
              )}
            </form>
            {plan && plan.picks.length === 0 && (
              <p className="mt-3 text-sm text-stone-700">
                No gift on this list fits ${plan.budget}. Try a larger budget.
              </p>
            )}
            {plan && plan.picks.length > 0 && (
              <div className="mt-4">
                <p className="text-sm text-stone-900">
                  <span className="font-semibold">
                    {plan.picks.length} {plan.picks.length === 1 ? "gift" : "gifts"} worth {money(plan.listedTotal)}
                  </span>{" "}
                  for about {money(plan.afterTotal)} of your ${plan.budget}
                  {plan.listedTotal - plan.afterTotal >= 0.5
                    ? `, if the codes work at checkout (about ${money(plan.listedTotal - plan.afterTotal)} off).`
                    : "."}
                </p>
                <ul className="mt-3 divide-y divide-stone-100 text-sm">
                  {plan.picks.map((p) => (
                    <li key={p.id} className="flex items-baseline justify-between gap-4 py-1.5">
                      <span className="min-w-0 truncate text-stone-800">{p.title}</span>
                      <span className="shrink-0 text-stone-600">
                        {p.percent > 0 ? (
                          <>
                            {money(p.listed)} listed, about{" "}
                            <span className="font-semibold text-stone-900">{money(p.after)}</span> with a{" "}
                            {p.percent}% code
                            {plan.unproven.includes(p.merchant) ? " (not yet proven)" : ""}
                          </>
                        ) : (
                          <span className="font-semibold text-stone-900">{money(p.listed)}</span>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
                {plan.extras.map((x) => (
                  <p key={x.merchant} className="mt-2 text-sm text-stone-700">
                    Also worth trying at {x.merchant}: a proven code for {money(x.dollarsOff)} off the order
                    {x.minOrder > 0 ? ` (orders of ${money(x.minOrder)} or more)` : ""}. It is not counted above.
                  </p>
                ))}
                <p className="mt-3 text-xs leading-relaxed text-stone-500">
                  These are estimates. Prices are the ones on the charity&rsquo;s list and can differ at the
                  store. A code is only counted when SimplyCodes lists it for the whole store and its tests
                  have not all failed. One marked &ldquo;not yet proven&rdquo; is listed but has not passed a test yet. Any
                  code can fail at checkout, and then that gift costs its listed price. Open &ldquo;Show working codes&rdquo; on a
                  gift to get the code.
                </p>
              </div>
            )}
          </section>
        )}

        <section className="mt-6">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 className="text-base font-bold text-stone-900">
              {sourceMode === "myregistry"
                ? plan
                  ? `${plan.picks.length} ${plan.picks.length === 1 ? "gift" : "gifts"} picked for your budget`
                  : noneProven
                  ? `${activeItems.length} gifts`
                  : `${provenItems.length} ${provenItems.length === 1 ? "gift" : "gifts"} with proven promo codes`
                : "Demo wishes"}
            </h2>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              {sourceMode === "myregistry" && registryInfo && (
                <button
                  onClick={() => setCoveredOnly((v) => !v)}
                  className="font-medium text-stone-600 underline decoration-stone-300 underline-offset-4 hover:text-stone-900"
                >
                  {coveredOnly
                    ? `Show more of the ${registryInfo.totalGifts} on the list`
                    : "Show only gifts with research"}
                </button>
              )}
              <button
                onClick={() => setSourceMode(sourceMode === "myregistry" ? "curated" : "myregistry")}
                className="font-medium text-stone-600 underline decoration-stone-300 underline-offset-4 hover:text-stone-900"
              >
                {sourceMode === "myregistry" ? "Add your own wish" : "Back to the charity list"}
              </button>
            </div>
          </div>

          {/* Good Value Summary & Filter Pills */}
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setValueFilter("all")}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                valueFilter === "all"
                  ? "bg-stone-900 text-white shadow-xs"
                  : "border border-stone-200 bg-white text-stone-700 hover:bg-stone-50"
              }`}
            >
              All ({activeItems.length})
            </button>
            <button
              type="button"
              onClick={() => setValueFilter("buy_now")}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                valueFilter === "buy_now"
                  ? "bg-emerald-700 text-white shadow-xs"
                  : "border border-emerald-200 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
              }`}
            >
              <TrendingUp className="h-3.5 w-3.5" />
              Buy Now ({valueSummary.buyNowCount})
            </button>
            <button
              type="button"
              onClick={() => setValueFilter("watch_later")}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                valueFilter === "watch_later"
                  ? "bg-amber-600 text-white shadow-xs"
                  : "border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100"
              }`}
            >
              <Clock className="h-3.5 w-3.5" />
              Watch Later ({valueSummary.watchLaterCount})
            </button>
            <button
              type="button"
              onClick={() => setValueFilter("watching")}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition ${
                valueFilter === "watching"
                  ? "bg-indigo-700 text-white shadow-xs"
                  : "border border-indigo-200 bg-indigo-50 text-indigo-900 hover:bg-indigo-100"
              }`}
            >
              {valueSummary.watchingCount > 0 ? (
                <BellRing className="h-3.5 w-3.5" />
              ) : (
                <Bell className="h-3.5 w-3.5" />
              )}
              Watching ({valueSummary.watchingCount})
            </button>
          </div>

          {/* Compact Watchlist Tray */}
          {valueSummary.watchedItems.length > 0 && (
            <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50/70 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-amber-950">
                  <BellRing className="h-4 w-4 text-amber-700" />
                  Watchlist ({valueSummary.watchedItems.length})
                  <span className="font-normal text-amber-900/80">
                    · Best re-check: {valueSummary.reminderTimingLabel}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const unique = Array.from(
                        new Set(
                          valueSummary.watchedItems.map((i) => i.merchant)
                        )
                      );
                      unique.forEach((m) => void verifyMerchant(m, true));
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-100"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Re-check Watched
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      downloadWatchlistReminderIcs(
                        valueSummary.watchedItems,
                        verifications
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-800"
                  >
                    <CalendarPlus className="h-3 w-3" />
                    Add Reminder (.ics)
                  </button>
                </div>
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {valueSummary.watchedItems.map((item) => {
                  const sig = evaluateGiftValue(
                    verifications[item.merchant],
                    checkoutsByMerchant[item.merchant]
                  );
                  return (
                    <span
                      key={item.id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-white px-2.5 py-1 text-[11px] text-stone-800"
                    >
                      <span
                        className={`h-2 w-2 rounded-full ${
                          sig.status === "buy_now"
                            ? "bg-emerald-500"
                            : "bg-amber-400"
                        }`}
                      />
                      <span className="max-w-[180px] truncate font-semibold">
                        {item.title}
                      </span>
                      <span className="text-stone-400">({item.merchant})</span>
                      <button
                        type="button"
                        onClick={() => handleToggleWatch(item.id)}
                        className="text-stone-400 hover:text-stone-700"
                        aria-label={`Remove ${item.title} from watchlist`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {sourceMode === "myregistry" && loadingRegistry ? (
            <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-stone-200 bg-white py-16 text-sm text-stone-600">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-700" />
              Loading the charity&rsquo;s gift list from MyRegistry
            </div>
          ) : sourceMode === "myregistry" && registryError ? (
            <div className="rounded-2xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-900">
              <strong>Could not load this gift list.</strong>{" "}
              {registryError}
              <button
                onClick={() => void loadMyRegistry(registryId)}
                className="ml-3 rounded-lg bg-rose-800 px-3 py-1 text-xs font-semibold text-white"
              >
                Retry
              </button>
            </div>
          ) : filteredItems !== null ? (
            filteredItems.length === 0 ? (
              <div className="rounded-2xl border border-stone-200 bg-white p-8 text-center text-sm text-stone-600">
                {valueFilter === "watching"
                  ? "No watched gifts yet. Click Watch on any gift card to save it here and set a deal re-check reminder."
                  : "No gifts match this deal filter right now."}
                <button
                  type="button"
                  onClick={() => setValueFilter("all")}
                  className="ml-3 rounded-lg bg-stone-900 px-3 py-1 text-xs font-semibold text-white hover:bg-stone-800"
                >
                  Show all gifts
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
                {filteredItems.map((item) => (
                  <RegistryCard
                    key={item.id}
                    item={item}
                    verification={verifications[item.merchant]}
                    verifyingMerchant={Boolean(scanningMerchants[item.merchant])}
                    isWatched={watchedIds.includes(item.id)}
                    onToggleWatch={handleToggleWatch}
                    onCheckoutLoaded={handleCheckoutLoaded}
                    onToggleClaim={handleToggleClaim}
                    onTrace={pushTrace}
                    claiming={claimingFor(item)}
                  />
                ))}
              </div>
            )
          ) : (
            <>
              {noneProven && sourceMode === "myregistry" && activeItems.length > 0 && (
                <p className="mb-3 text-sm text-stone-600">
                  {activeItems.some((i) => verifications[i.merchant]?.status === "error")
                    ? "The store check with SimplyCodes did not finish, so the whole list is shown."
                    : "SimplyCodes has no proven codes for these stores right now, so the whole list is shown."}
                </p>
              )}
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
                {mainItems.map((item) => (
                  <RegistryCard
                    key={item.id}
                    item={item}
                    verification={verifications[item.merchant]}
                    verifyingMerchant={Boolean(scanningMerchants[item.merchant])}
                    isWatched={watchedIds.includes(item.id)}
                    onToggleWatch={handleToggleWatch}
                    onCheckoutLoaded={handleCheckoutLoaded}
                    onToggleClaim={handleToggleClaim}
                    onTrace={pushTrace}
                    claiming={claimingFor(item)}
                  />
                ))}
              </div>
              {restItems.length > 0 && (
                <div className="mt-5">
                  <button
                    onClick={() => setShowRest((v) => !v)}
                    aria-expanded={showRest}
                    className="flex w-full items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-5 py-3.5 text-left text-sm text-stone-700 hover:border-stone-300"
                  >
                    <span>
                      {checkingStores
                        ? `Checking stores for proven codes. ${restItems.length} more ${restItems.length === 1 ? "gift" : "gifts"} so far`
                        : `${restItems.length} more ${restItems.length === 1 ? "gift" : "gifts"}, no proven codes right now`}
                    </span>
                    <span className="font-medium underline decoration-stone-300 underline-offset-4">
                      {showRest ? "Hide" : "Show them"}
                    </span>
                  </button>
                  {showRest && (
                    <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
                      {restItems.map((item) => (
                        <RegistryCard
                          key={item.id}
                          item={item}
                          verification={verifications[item.merchant]}
                          verifyingMerchant={Boolean(scanningMerchants[item.merchant])}
                          isWatched={watchedIds.includes(item.id)}
                          onToggleWatch={handleToggleWatch}
                          onCheckoutLoaded={handleCheckoutLoaded}
                          onToggleClaim={handleToggleClaim}
                          onTrace={pushTrace}
                          claiming={claimingFor(item)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      </main>

      <McpTraceDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        traces={traces}
      />
    </div>
  );
}
