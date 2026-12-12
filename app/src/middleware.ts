import { NextRequest, NextResponse } from "next/server";
import { authkit, handleAuthkitProxy } from "@workos-inc/authkit-nextjs";
import { authConfigured } from "./lib/auth";

const deny = (status: number, error: string) =>
  NextResponse.json({ error }, { status, headers: { "Cache-Control": "private, no-store" } });

// Shared across serverless instances. Count requests, including cache hits, as
// a conservative upper bound. These are separate from live usage in the drawer.
async function withinBudget(path: string, method: string) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || new URL(url).protocol !== "https:" || !token) throw new Error("Storage unavailable");
  const group = path === "/api/claims" && method === "GET" ? "poll" :
    /\/(checkout|verify-code)$/.test(path) ? "promo" :
    path.startsWith("/api/gemini/") ? "gemini" : "general";
  const limit = group === "poll" ? 6000 : group === "general" ? 500 : 30;
  const now = Date.now();
  const keys = [`minute:${Math.floor(now / 60000)}`, `${group}:${Math.floor(now / 86400000)}`]
    .map(key => "giftforward:personal:" + key);
  const script = `
    local minute = redis.call('INCR', KEYS[1])
    if minute == 1 then redis.call('EXPIRE', KEYS[1], 120) end
    if minute > 60 then return 0 end
    local daily = redis.call('INCR', KEYS[2])
    if daily == 1 then redis.call('EXPIRE', KEYS[2], 172800) end
    if daily > tonumber(ARGV[1]) then return 0 end
    return 1`;
  const response = await fetch(url, {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", script, 2, ...keys, limit]),
  });
  if (!response.ok) throw new Error("Storage unavailable");
  const data = await response.json();
  if (data.error || ![0, 1].includes(data.result)) throw new Error("Invalid budget response");
  return data.result === 1;
}

export default async function middleware(req: NextRequest) {
  const hosted = process.env.NODE_ENV === "production";
  const path = req.nextUrl.pathname.replace(/\/+$/, "") || "/";
  const api = path.startsWith("/api/");
  try {
    if (!authConfigured()) return hosted ? deny(503, "Sign-in unavailable") : NextResponse.next();
    if (!hosted && (path === "/" || (api && path !== "/api/claims"))) return NextResponse.next();
    const { session, headers } = await authkit(req);
    const next = handleAuthkitProxy(req, headers);
    if (!hosted || (!api && path !== "/")) return next;

    const owner = process.env.GIFTFORWARD_OWNER_ID?.trim();
    if (!owner) return deny(503, "Private access is not configured");
    if (!session.user || session.user.id !== owner) {
      if (api) return deny(session.user ? 403 : 401, "Private access required");
      const action = session.user
        ? '<p>Private preview. This account does not have access.</p><form method="post" action="/sign-out"><button>Sign out</button></form>'
        : '<a href="/sign-in">Sign in to GiftForward</a>';
      return new NextResponse('<title>GiftForward</title>' + action, {
        headers: { "Content-Type": "text/html", "Cache-Control": "private, no-store" },
      });
    }
    next.headers.set("Cache-Control", "private, no-store");
    if (api) {
      if (req.method !== "GET" && req.headers.get("origin") !==
          new URL(process.env.NEXT_PUBLIC_WORKOS_REDIRECT_URI!).origin) {
        return deny(403, "Invalid origin");
      }
      if (!(await withinBudget(path, req.method))) return deny(429, "Request limit reached. Try again later.");
    }
    return next;
  } catch {
    return deny(503, "Private access temporarily unavailable");
  }
}

export const config = { runtime: "nodejs", matcher: ["/", "/api/:path*", "/sign-in", "/sign-out", "/callback"] };
