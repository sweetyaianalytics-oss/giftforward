// From app/: node --test tests/redis.test.cjs. All network and identity inputs are simulated.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

function load(file, imports, fetch) {
  const source = fs.readFileSync(path.join(__dirname, "../src", file + ".ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  const exports = {};
  new Function("exports", "require", "fetch", outputText)(
    exports, id => imports[id] ?? require(id), fetch
  );
  return exports;
}

const config = {
  UPSTASH_REDIS_REST_URL: "https://redis.invalid/",
  UPSTASH_REDIS_REST_TOKEN: "mock",
};
const origin = "http://localhost:3000";
const stored = (fields = {}) => {
  const end = Date.now() + 60_000;
  return JSON.stringify({
    giftId: "7", userId: "alice", name: "A.", claimedAt: new Date().toISOString(),
    expiresAt: new Date(end).toISOString(), expiresMs: end, ...fields,
  });
};
const ok = result => Response.json({ result });

function setup(reply, settings = config) {
  const requests = [];
  const claims = load("lib/claims", {
    "@/lib/env": { getEnv: name => settings[name] },
  }, async (url, options) => {
    const args = JSON.parse(options.body);
    requests.push({ url, options, args });
    return reply(args);
  });
  const auth = load("lib/auth", { "@workos-inc/authkit-nextjs": {} });
  let viewer;
  const route = load("app/api/claims/route", {
    "@/lib/claims": claims,
    "@/lib/auth": { ...auth, authConfigured: () => true, getViewer: async () => viewer },
    "@/lib/mcp": { callMcpTool: async () => ({ structured: { gifts: [{ giftId: 7 }] } }) },
  });
  async function request(method, id = "alice", from = origin) {
    viewer = id ? { id, displayName: "A." } : null;
    const response = await route[method](new Request(origin + "/api/claims?registryId=42", {
      method, headers: { origin: from, host: "localhost:3000", "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify({ registryId: 42, giftId: 7, userId: "spoof" }),
    }));
    return { status: response.status, body: await response.json() };
  }
  return { get store() { return claims.getClaimStore(); }, requests, request };
}

test("Redis REST connectivity uses authenticated POST, timeout and an uncached registry read", async () => {
  const { store, requests } = setup(() => ok([]));
  assert.equal(store.kind, "redis");
  assert.deepEqual(await store.list(42), {});
  const [{ url, options, args }] = requests;
  assert.equal(url, "https://redis.invalid");
  assert.equal(options.headers.Authorization, "Bearer mock");
  assert.equal(options.method, "POST");
  assert.equal(options.cache, "no-store");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(args, ["HGETALL", "giftproof:claims:42"]);
});

test("claim survives a new store instance and reads respect owner and privacy", async () => {
  let saved;
  const first = setup(args => {
    saved = args[6];
    return ok(saved);
  });
  const created = await first.request("POST");
  assert.equal(created.status, 200);
  assert.equal(created.body.claim.mine, true);
  assert.equal(JSON.parse(saved).userId, "alice");
  const second = setup(() => ok(["7", saved]));
  assert.equal((await second.request("GET")).body.claims["7"].mine, true);
  const other = await second.request("GET", "bob");
  assert.equal(other.body.claims["7"].mine, false);
  assert.equal(other.body.claims["7"].userId, undefined);
});

test("simultaneous claim attempts each issue one atomic EVAL and honor the same winner", async () => {
  // Mock the first-writer result returned by Redis, not a separate client-side read/write.
  let winner;
  const { requests, store } = setup(args => {
    winner ??= args[6];
    return ok(winner);
  });
  const users = ["alice", "bob", "chris", "dee", "eve", "fox"];
  const results = await Promise.all(users.map(userId =>
    store.claim(42, JSON.parse(stored({ userId })), 5)));
  assert.equal(requests.length, users.length);
  for (const { args } of requests) {
    assert.equal(args[0], "EVAL");
    assert.equal(args[2], 1);
    assert.equal(args[3], "giftproof:claims:42");
    assert.match(args[1], /HGET/);
    assert.match(args[1], /HSET/);
  }
  assert.equal(results.filter((r, i) => r.userId === users[i]).length, 1);
  assert.equal(new Set(results.map(r => r.userId)).size, 1);
});

test("unauthenticated and cross-site writes never reach storage", async () => {
  const { request, requests } = setup(() => ok("released"));
  for (const method of ["POST", "DELETE"]) {
    assert.equal((await request(method, null)).status, 401);
    assert.equal((await request(method, "alice", "https://other.invalid")).status, 403);
  }
  assert.equal(requests.length, 0);
});

test("conflicts, non-owner release, missing hold and confirmed release are distinct", async () => {
  const { request, requests } = setup(args =>
    ok(args[1].includes("HSET") ? stored() : args[5] === "alice" ? "released" : "not_owner"));
  assert.equal((await request("POST", "bob")).status, 409);
  assert.equal((await request("DELETE", "bob")).status, 403);
  assert.equal(requests[1].args[5], "bob");
  assert.deepEqual(await request("DELETE"), { status: 200, body: { released: true } });
  assert.equal((await setup(() => ok("none")).request("DELETE")).body.released, false);
});

test("timeouts, network errors, HTTP failures and malformed envelopes fail closed on all routes", async () => {
  for (const reply of [
    () => { throw new DOMException("private diagnostic", "TimeoutError"); },
    () => { throw new TypeError("private diagnostic"); },
    () => Response.json({ result: "released" }, { status: 503 }),
    () => Response.json({ error: "private diagnostic" }, { status: 401 }),
    () => Response.json({ error: "private diagnostic", result: "released" }),
    () => new Response("not JSON"),
    () => new Response(null, { status: 204 }),
    () => Response.json(null), () => Response.json({}), () => ok(null),
  ]) {
    const { request, requests, store } = setup(reply);
    for (const method of ["GET", "POST", "DELETE"]) {
      const { status, body } = await request(method);
      assert.equal(status, 502);
      assert.deepEqual(Object.keys(body), ["error"]);
      assert.doesNotMatch(body.error, /private diagnostic/);
    }
    assert.equal(store.kind, "redis");
    assert.equal(requests.length, 3); // No automatic retry of an uncertain write.
  }
});

test("invalid hash fields or records reject the whole list; genuine expiry is filtered", async () => {
  const good = stored();
  const { store } = setup(() => ok(result));
  let result;
  for (result of [{}, "empty", ["7"], ["7", good, "8", "broken"], ["7", good, "7", good],
    ["8", good], ["7", stored({ expiresMs: 1 })], ["7", stored({ claimedAt: "invalid" })],
    ["7", stored({ name: null })], ["7", stored({ userId: "" })]]) {
    await assert.rejects(store.list(42));
  }
  result = ["7", stored({ claimedAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString(), expiresMs: 1 })];
  assert.deepEqual(await store.list(42), {});
});

test("unconfirmed write results never produce a successful API response", async () => {
  let result;
  const { request } = setup(() => ok(result));
  for (result of [false, "OK", {}, [], stored({ giftId: "8" }), stored({ expiresMs: 0 }),
    stored({ claimedAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString(), expiresMs: 1 })]) {
    assert.equal((await request("POST")).status, 502);
    assert.equal((await request("DELETE")).status, 502);
  }
});

test("a lost write acknowledgement returns an error even if a later read confirms the claim", async () => {
  let saved;
  const { request, requests } = setup(args => {
    if (args[0] === "HGETALL") return ok(["7", saved]);
    saved = args[6];
    throw new DOMException("connection lost", "TimeoutError");
  });
  assert.equal((await request("POST")).status, 502);
  assert.equal((await request("GET")).body.claims["7"].mine, true);
  assert.equal(requests.length, 2);
});

test("partial Redis settings never combine credentials or silently enable file claims", async () => {
  const { request, requests } = setup(() => ok([]), {
    UPSTASH_REDIS_REST_URL: config.UPSTASH_REDIS_REST_URL,
    KV_REST_API_TOKEN: "mock",
  });
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await request(method)).status, 502);
  }
  assert.equal(requests.length, 0);
  const kv = setup(() => ok([]), {
    KV_REST_API_URL: config.UPSTASH_REDIS_REST_URL, KV_REST_API_TOKEN: "mock",
  });
  assert.equal(kv.store.kind, "redis");
});

test("a limit response cannot turn into a successful claim on a failed follow-up read", async () => {
  const { request, requests } = setup(args => args[0] === "EVAL" ? ok("LIMIT") : ok({}));
  assert.equal((await request("POST")).status, 502);
  assert.deepEqual(requests.map(r => r.args[0]), ["EVAL", "HGETALL"]);
});
