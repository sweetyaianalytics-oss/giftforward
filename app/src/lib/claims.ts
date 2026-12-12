import fs from "fs/promises";
import path from "path";
import { getEnv } from "@/lib/env";

/**
 * Gift claims: one person holds a gift at a time.
 *
 * WorkOS says who the person is; this store remembers which gift they took.
 * Two drivers share one rule ("the first claim wins, a later one gets the winner back"):
 *  - Redis over REST (Upstash / Vercel KV): one Lua script per write, so the
 *    check and the write cannot interleave across serverless instances.
 *  - A local file per gift, for `next dev` only. It is safe inside one Node
 *    process and is refused in production, where instances do not share a disk.
 */

export interface ClaimRecord {
  giftId: string;
  userId: string;
  /** Display name only (first name, last initial). No email is stored. */
  name: string;
  claimedAt: string;
  expiresAt: string;
}

export type ReleaseResult = "released" | "not_owner" | "none";

export interface ClaimStore {
  kind: "redis" | "file";
  /** Returns the record that holds the gift after the call: the caller's, or the earlier winner's. */
  claim(registryId: number, record: ClaimRecord, maxPerPerson: number): Promise<ClaimRecord | "limit">;
  release(registryId: number, giftId: string, userId: string): Promise<ReleaseResult>;
  list(registryId: number): Promise<Record<string, ClaimRecord>>;
}

/** A claim holds a gift for 48 hours, so an abandoned claim does not block it for the season. */
export const CLAIM_HOLD_MS = 48 * 60 * 60 * 1000;
export const MAX_CLAIMS_PER_PERSON = 5;

const isLive = (c: ClaimRecord, now: number) => Date.parse(c.expiresAt) > now;

function parseRecord(raw: unknown): ClaimRecord | null {
  try {
    const c = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (c && typeof c.userId === "string" && typeof c.giftId === "string" && typeof c.expiresAt === "string") {
      return c as ClaimRecord;
    }
  } catch {
    // fall through
  }
  return null;
}

/* ---------------------------------- Redis ---------------------------------- */

function invalidReply(): never {
  throw new Error("Invalid response from the claims store");
}

// The hash field, public expiry and Lua's numeric expiry must all agree.
function redisRecord(raw: unknown, giftId: string): ClaimRecord {
  const record = parseRecord(raw);
  if (
    !record || record.giftId !== giftId || !record.userId.trim() ||
    typeof record.name !== "string" || !record.name.trim() ||
    typeof record.claimedAt !== "string"
  ) return invalidReply();
  const start = Date.parse(record.claimedAt);
  const end = Date.parse(record.expiresAt);
  if (
    !(end > start) || !("expiresMs" in record) || record.expiresMs !== end ||
    new Date(start).toISOString() !== record.claimedAt ||
    new Date(end).toISOString() !== record.expiresAt
  ) {
    return invalidReply();
  }
  return record;
}

// KEYS[1] = hash of giftId -> claim JSON. ARGV: giftId, userId, new claim JSON, now (ms), max per person.
const CLAIM_LUA = `
local now = tonumber(ARGV[4])
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if cur then
  local c = cjson.decode(cur)
  if tonumber(c.expiresMs) > now then return cur end
end
local held = 0
local all = redis.call('HGETALL', KEYS[1])
for i = 1, #all, 2 do
  local c = cjson.decode(all[i + 1])
  if tonumber(c.expiresMs) <= now then
    redis.call('HDEL', KEYS[1], all[i])
  elseif c.userId == ARGV[2] then
    held = held + 1
  end
end
if held >= tonumber(ARGV[5]) then return 'LIMIT' end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
return ARGV[3]
`;

// KEYS[1] = hash. ARGV: giftId, userId, now (ms).
const RELEASE_LUA = `
local cur = redis.call('HGET', KEYS[1], ARGV[1])
if not cur then return 'none' end
local c = cjson.decode(cur)
if tonumber(c.expiresMs) <= tonumber(ARGV[3]) then redis.call('HDEL', KEYS[1], ARGV[1]) return 'none' end
if c.userId ~= ARGV[2] then return 'not_owner' end
redis.call('HDEL', KEYS[1], ARGV[1])
return 'released'
`;

function redisStore(url: string, token: string): ClaimStore {
  const key = (registryId: number) => `giftproof:claims:${registryId}`;

  async function command(args: (string | number)[]): Promise<unknown> {
    // A timeout can occur after Redis has committed a write. Never replay it
    // or switch to the independent file store on an uncertain result.
    let json: unknown;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error();
      json = await res.json();
    } catch {
      throw new Error("Could not confirm the claims store response");
    }
    if (!json || typeof json !== "object" || !("result" in json) ||
        "error" in json || json.result == null) return invalidReply();
    return json.result;
  }

  // The Lua scripts compare numbers, so the stored JSON carries expiresMs beside the ISO string.
  const withMs = (r: ClaimRecord) => JSON.stringify({ ...r, expiresMs: Date.parse(r.expiresAt) });

  return {
    kind: "redis",
    async claim(registryId, record, maxPerPerson) {
      const out = await command([
        "EVAL", CLAIM_LUA, 1, key(registryId),
        record.giftId, record.userId, withMs(record), Date.now(), maxPerPerson,
      ]);
      if (out === "LIMIT") return "limit";
      const winner = redisRecord(out, record.giftId);
      if (!isLive(winner, Date.now())) return invalidReply();
      return winner;
    },
    async release(registryId, giftId, userId) {
      const out = await command(["EVAL", RELEASE_LUA, 1, key(registryId), giftId, userId, Date.now()]);
      if (out !== "released" && out !== "not_owner" && out !== "none") return invalidReply();
      return out;
    },
    async list(registryId) {
      const out = await command(["HGETALL", key(registryId)]);
      if (!Array.isArray(out) || out.length % 2 !== 0) return invalidReply();
      const seen = new Set<string>();
      const now = Date.now();
      const claims: Record<string, ClaimRecord> = {};
      for (let i = 0; i < out.length; i += 2) {
        const id = out[i];
        if (typeof id !== "string" || !/^\d{1,15}$/.test(id) || seen.has(id)) return invalidReply();
        seen.add(id);
        const c = redisRecord(out[i + 1], id);
        if (isLive(c, now)) claims[id] = c;
      }
      return claims;
    },
  };
}

/* ----------------------------------- File ---------------------------------- */

// One promise chain per registry: every write waits for the one before it.
const fileLocks = new Map<number, Promise<unknown>>();

function fileStore(dir: string): ClaimStore {
  const file = (registryId: number) => path.join(dir, `registry-${registryId}.json`);

  async function read(registryId: number): Promise<Record<string, ClaimRecord>> {
    try {
      const all = JSON.parse(await fs.readFile(file(registryId), "utf8")) as Record<string, ClaimRecord>;
      const now = Date.now();
      return Object.fromEntries(Object.entries(all).filter(([, c]) => parseRecord(c) && isLive(c, now)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
  }

  async function write(registryId: number, claims: Record<string, ClaimRecord>) {
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${file(registryId)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(claims, null, 2));
    await fs.rename(tmp, file(registryId));
  }

  function locked<T>(registryId: number, fn: () => Promise<T>): Promise<T> {
    const prev = fileLocks.get(registryId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    fileLocks.set(registryId, run.catch(() => undefined));
    return run;
  }

  return {
    kind: "file",
    claim: (registryId, record, maxPerPerson) =>
      locked(registryId, async () => {
        const claims = await read(registryId);
        const cur = claims[record.giftId];
        if (cur) return cur;
        const held = Object.values(claims).filter((c) => c.userId === record.userId).length;
        if (held >= maxPerPerson) return "limit" as const;
        claims[record.giftId] = record;
        await write(registryId, claims);
        return record;
      }),
    release: (registryId, giftId, userId) =>
      locked(registryId, async () => {
        const claims = await read(registryId);
        const cur = claims[giftId];
        if (!cur) return "none" as const;
        if (cur.userId !== userId) return "not_owner" as const;
        delete claims[giftId];
        await write(registryId, claims);
        return "released" as const;
      }),
    list: read,
  };
}

/* --------------------------------- Selection -------------------------------- */

let store: ClaimStore | null | undefined;

/** null when no shared store is configured: the site then says claiming is not set up, instead of pretending. */
export function getClaimStore(): ClaimStore | null {
  if (store !== undefined) return store;
  // Never mix credentials from two providers or silently switch to disk
  // when a configured provider is missing one of its settings.
  for (const prefix of ["UPSTASH_REDIS_REST", "KV_REST_API"]) {
    const url = getEnv(`${prefix}_URL`);
    const token = getEnv(`${prefix}_TOKEN`);
    if (!url && !token) continue;
    if (!url || !token) throw new Error("Incomplete claims store configuration");
    store = redisStore(url.replace(/\/+$/, ""), token);
    return store;
  }
  if (process.env.NODE_ENV !== "production") {
    store = fileStore(getEnv("CLAIMS_DIR") || path.resolve(process.cwd(), ".cache", "claims"));
  } else {
    store = null;
  }
  return store;
}
