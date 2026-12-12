import { NextResponse } from "next/server";
import { authConfigured, getViewer, sameOrigin } from "@/lib/auth";
import { CLAIM_HOLD_MS, MAX_CLAIMS_PER_PERSON, getClaimStore, type ClaimRecord } from "@/lib/claims";
import { callMcpTool } from "@/lib/mcp";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** What a visitor may know about a claim: who (first name, last initial), whether it is theirs, and until when. */
function publicClaim(c: ClaimRecord, viewerId?: string) {
  return {
    by: c.userId === viewerId ? "you" : c.name,
    mine: c.userId === viewerId,
    claimedAt: c.claimedAt,
    expiresAt: c.expiresAt,
  };
}

function parseRegistryId(v: unknown): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * The registry's gifts still available, as MyRegistry reports them right now (not the cached list the
 * page was drawn from, which can be minutes old). Throws when MyRegistry gives no list, so an outage
 * is never mistaken for "that gift is gone".
 */
async function availableGifts(registryId: number): Promise<Record<string, unknown>[]> {
  const res = await callMcpTool(
    "myregistry",
    "list_gifts_registry",
    { registryId, purchaseStatus: "available" },
    { useCache: true, forceRefresh: true }
  );
  const container = (res.structured.data as Record<string, unknown> | undefined) ?? res.structured;
  if (!Array.isArray(container.gifts)) throw new Error("MyRegistry did not return the gift list. Try again.");
  return (container.gifts as Record<string, unknown>[]).filter((g) => !g.isUnavailable);
}

/** Only ever send a donor to MyRegistry's own purchase page. */
function purchaseUrlOf(gift: Record<string, unknown>): string | null {
  try {
    const u = new URL(String(gift.giftPurchaseUrl || ""));
    return u.protocol === "https:" && u.hostname === "www.myregistry.com" ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function GET(req: Request) {
  const registryId = parseRegistryId(new URL(req.url).searchParams.get("registryId"));
  if (!registryId) return NextResponse.json({ error: "Valid numeric registryId is required" }, { status: 400 });

  try {
    const store = getClaimStore();
    if (!authConfigured() || !store) {
      return NextResponse.json({ configured: false, viewer: null, claims: {}, maxPerPerson: MAX_CLAIMS_PER_PERSON });
    }
    const viewer = await getViewer();
    const all = await store.list(registryId);
    const claims = Object.fromEntries(Object.entries(all).map(([id, c]) => [id, publicClaim(c, viewer?.id)]));
    return NextResponse.json({
      configured: true,
      viewer: viewer ? { displayName: viewer.displayName } : null,
      claims,
      maxPerPerson: MAX_CLAIMS_PER_PERSON,
    });
  } catch {
    return NextResponse.json({ error: "Could not check gift reservations." }, { status: 502 });
  }
}

async function readWrite(req: Request) {
  const store = getClaimStore();
  if (!authConfigured() || !store) {
    return { fail: NextResponse.json({ error: "Claiming is not set up on this site" }, { status: 503 }) };
  }
  if (!sameOrigin(req)) return { fail: NextResponse.json({ error: "Cross-site request refused" }, { status: 403 }) };
  const viewer = await getViewer();
  if (!viewer) return { fail: NextResponse.json({ error: "Sign in to claim a gift" }, { status: 401 }) };
  const body = (await req.json().catch(() => null)) as { registryId?: unknown; giftId?: unknown } | null;
  const registryId = parseRegistryId(body?.registryId);
  const giftId = typeof body?.giftId === "string" || typeof body?.giftId === "number" ? String(body.giftId) : "";
  if (!registryId || !/^\d{1,15}$/.test(giftId)) {
    return { fail: NextResponse.json({ error: "registryId and giftId are required" }, { status: 400 }) };
  }
  return { store, viewer, registryId, giftId };
}

export async function POST(req: Request) {
  try {
    const ctx = await readWrite(req);
    if ("fail" in ctx) return ctx.fail;
    const { store, viewer, registryId, giftId } = ctx;

    const gifts = await availableGifts(registryId);
    const gift = gifts.find((g) => String(g.giftId) === giftId);
    if (!gift) {
      return NextResponse.json(
        { error: "That gift is no longer on the list of available gifts" },
        { status: 404 }
      );
    }

    const now = Date.now();
    const mine: ClaimRecord = {
      giftId,
      userId: viewer.id,
      name: viewer.displayName,
      claimedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + CLAIM_HOLD_MS).toISOString(),
    };
    let winner = await store.claim(registryId, mine, MAX_CLAIMS_PER_PERSON);
    if (winner === "limit") {
      // Gifts this person already bought have left the available list; their holds should not block a new claim.
      const available = new Set(gifts.map((g) => String(g.giftId)));
      const held = Object.values(await store.list(registryId)).filter((c) => c.userId === viewer.id);
      const bought = held.filter((c) => !available.has(c.giftId));
      for (const c of bought) await store.release(registryId, c.giftId, viewer.id);
      if (bought.length > 0) winner = await store.claim(registryId, mine, MAX_CLAIMS_PER_PERSON);
    }
    if (winner === "limit") {
      return NextResponse.json(
        { error: `You are holding ${MAX_CLAIMS_PER_PERSON} gifts. Release one, or wait for a hold to end.` },
        { status: 409 }
      );
    }
    if (winner.userId !== viewer.id) {
      return NextResponse.json(
        { error: "Someone else claimed this gift first", claim: publicClaim(winner, viewer.id) },
        { status: 409 }
      );
    }
    return NextResponse.json({ claim: publicClaim(winner, viewer.id), purchaseUrl: purchaseUrlOf(gift) });
  } catch {
    return NextResponse.json({
      error: "We couldn't confirm your reservation. Refresh to check before trying again.",
    }, { status: 502 });
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await readWrite(req);
    if ("fail" in ctx) return ctx.fail;
    const result = await ctx.store.release(ctx.registryId, ctx.giftId, ctx.viewer.id);
    if (result === "not_owner") {
      return NextResponse.json({ error: "Only the person who claimed a gift can release it" }, { status: 403 });
    }
    return NextResponse.json({ released: result === "released" });
  } catch {
    return NextResponse.json({
      error: "We couldn't confirm the release. Refresh to check before trying again.",
    }, { status: 502 });
  }
}
