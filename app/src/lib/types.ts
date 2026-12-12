export interface McpTraceEntry {
  id: string;
  server: "myregistry" | "axioms" | "simplycodes" | "gemini";
  endpoint: string;
  tool: string;
  args: Record<string, unknown>;
  latencyMs: number;
  timestamp: string;
  cached: boolean;
  local?: boolean;
  status: string;
  promoCapImpact: boolean;
}

export interface TruthLaw {
  id: string;
  text: string;
  tier: string;
  layer: string;
}

export interface TruthConsultData {
  status: "ok" | "not_covered" | "refused" | "error";
  category?: string;
  pack_id?: string;
  corpus_epoch?: string;
  laws: TruthLaw[];
  reason?: string;
  consultFocus?: string;
  rawText?: string;
}

export interface AxiomsCheckClaim {
  index: number;
  text: string;
  state: string;
  plain_truth: string | null;
  tier: string | null;
  what_would_change: string | null;
  reason: string | null;
  graded_at: string | null;
  decided_by: string | null;
}

export interface AxiomsCheckData {
  status: "pending" | "graded" | "budget_deferred" | "check_failed" | "refused" | "error";
  checkId?: string;
  retryAfterMs?: number;
  claims: AxiomsCheckClaim[];
  gradedAt?: string;
  reason?: string;
}

export interface MerchantVerificationData {
  status: "ok" | "refused" | "error";
  merchantName?: string;
  merchantSlug?: string;
  domain?: string;
  verdict?: "VERIFIED_OK" | "CONFIDENT_NO" | "UNTESTED" | "WITHHELD" | string;
  testedCount?: number | null;
  workingCount?: number | null;
  workingRate?: number | null;
  lastVerifiedAt?: string | null;
  freshness?: string;
  ttlSeconds?: number | null;
  expectedDecayRate?: number | null;
  capsule?: string;
  caveats?: string[];
  refusal?: string;
  methodologyUrl?: string;
}

export interface SimplyCodesOffer {
  code_ref: string;
  title: string;
  offer_type?: string;
  percent_off?: number;
  amount_off?: number;
  storewide?: boolean;
  status?: "green" | "yellow" | "red" | string;
  verified?: boolean;
  confidence?: number;
  success_rate?: number;
  attempts?: number;
  checkout_tests?: number;
  days_since_last_success?: number;
  last_verified_at?: string;
  ends_on?: string;
  store_url?: string;
  reveal_url?: string;
  action_kind?: string;
}

export interface CheckoutResolveData {
  status: "ok" | "refused" | "unresolved" | "error";
  verdict?: string;
  capsule?: string;
  checkoutLink?: string | null;
  checkoutLinkKind?: string | null;
  offers: SimplyCodesOffer[];
  merchantName?: string;
  merchantSlug?: string;
  verifiedAt?: string;
  ttlSeconds?: number | null;
  expectedDecayRate?: number | null;
  freshness?: string;
  refusal?: string;
  attributionNote?: string;
}

export interface VerifyCodeData {
  status: "ok" | "refused" | "error";
  verdict?: string;
  capsule?: string;
  offers: SimplyCodesOffer[];
  codeRef?: string | null;
  verifiedAt?: string;
  refusal?: string;
}

export interface LivePriceResult {
  available: boolean;
  modelUsed?: string;
  reportedPrice?: string;
  sources?: Array<{ title: string; url: string }>;
  notice?: string;
}

export interface MyRegistryInfo {
  registryId: number;
  title: string;
  city?: string;
  state?: string;
  registryType?: string;
  registryUrl?: string;
  totalGifts: number;
  coveredCount: number;
}

export interface MyRegistrySearchResult {
  registryId: number;
  registryType?: string;
  firstName?: string;
  lastName?: string;
  city?: string;
  state?: string;
  registryUrl?: string;
}

/** A claim as any visitor may see it. */
export interface GiftClaim {
  by: string;
  mine: boolean;
  claimedAt: string;
  expiresAt: string;
}

export interface ClaimsState {
  configured: boolean;
  viewer: { displayName: string } | null;
  claims: Record<string, GiftClaim>;
  maxPerPerson: number;
}

export interface RegistryItem {
  id: string;
  source?: "myregistry" | "curated";
  /** MyRegistry's own id for the gift; claims are keyed by it. */
  giftId?: string;
  /** MyRegistry's purchase page for the gift, which is how the charity learns it was bought. */
  purchaseUrl?: string;
  childName: string;
  ageGroup: string;
  wishNote: string;
  title: string;
  merchant: string;
  merchantDisplay: string;
  merchantVia?: string;
  categorySlug?: string;
  topicQuery: string;
  consultQuestion: string;
  sampleClaim?: string;
  estimatedPrice: number;
  priceSourceLabel?: string;
  imageUrl?: string;
  priority: "high" | "standard";
  claimed: boolean;
  claimedBy?: string;
  tag: string;
  axiomsCovered?: boolean;
}
