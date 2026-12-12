const test = require("node:test");
const assert = require("node:assert/strict");
const ts = require("typescript");
const { readFileSync } = require("node:fs");
const { NextRequest, NextResponse } = require("next/server");

function load(file, imports, fetch, env = {}) {
  const source = readFileSync(__dirname + "/../src/" + file + ".ts", "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const out = {};
  new Function("exports", "require", "fetch", "process", outputText)(
    out, id => imports[id] ?? require(id), fetch, { env }
  );
  return out;
}

const origin = "https://example.invalid";
async function request({ user = "owner", owner = "owner", from = origin, result = 1,
                         path = "/api/mcp/checkout", configured = true } = {}) {
  const calls = [];
  const middleware = load("middleware", {
    "./lib/auth": { authConfigured: () => configured },
    "@workos-inc/authkit-nextjs": {
      authkit: async () => ({ session: { user: user && { id: user } }, headers: new Headers() }),
      handleAuthkitProxy: () => NextResponse.next(),
    },
  }, async (_, init) => {
    calls.push(JSON.parse(init.body));
    if (result === "timeout") throw new Error("timeout");
    return Response.json({ result });
  }, {
    NODE_ENV: "production", GIFTFORWARD_OWNER_ID: owner,
    UPSTASH_REDIS_REST_URL: origin, UPSTASH_REDIS_REST_TOKEN: "mock",
    NEXT_PUBLIC_WORKOS_REDIRECT_URI: origin + "/callback",
  }).default;
  const response = await middleware(new NextRequest(origin + path, {
    method: "POST", headers: { origin: from },
  }));
  return { status: response.status, calls };
}

test("hosted APIs reject anonymous, wrong-owner and cross-site requests before Redis", async () => {
  for (const [options, status] of [[{ user: null }, 401], [{ user: "other" }, 403],
      [{ from: "https://other.invalid" }, 403], [{ configured: false }, 503], [{ owner: "" }, 503]]) {
    assert.deepEqual(await request(options), { status, calls: [] });
  }
});

test("owner requests use a shared promo budget and separate Gemini limit", async () => {
  for (const [path, group] of [["/api/mcp/checkout", "promo"], ["/api/mcp/verify-code/", "promo"],
                              ["/api/gemini/enrich", "gemini"]]) {
    const { calls, status } = await request({ path });
    assert.equal(status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "EVAL");
    assert.ok(calls[0][4].includes(":" + group + ":"));
    assert.equal(calls[0][5], 30);
  }
});

test("exhausted budget, Redis failure or malformed reply blocks access", async () => {
  assert.equal((await request({ result: 0 })).status, 429);
  for (const result of ["timeout", null, true, "1"]) {
    assert.equal((await request({ result })).status, 503);
  }
});

test("failed MCP tools, empty results and rate limits never replay a write or leak error details", async () => {
  for (const reply of [{ result: { isError: true, content: [{text:"private"}] } },
      { result: {} }, { error: { message: "private" } }, { result: { structuredContent: { status: "error" } } }, 429]) {
    let calls = 0;
    const { callMcpTool } = load("lib/mcp", {
      "next/cache": {}, "./env": { getAxiomsConfig: () => ({ apiKey: "mock", dealsUrl: origin }) },
    }, async (_, init) => {
      if (JSON.parse(init.body).method !== "tools/call") return Response.json({ result: {} });
      calls++;
      return reply === 429 ? new Response("private", { status: 429 }) : Response.json(reply);
    });
    await assert.rejects(callMcpTool("simplycodes", "report_code_outcome", {}), e =>
      e.message.startsWith("MCP") && !e.message.includes("private"));
    assert.equal(calls, 1);
  }
});

test("coupon outcome requires explicit confirmation", async () => {
  for (const recorded of [undefined, false, "true", true]) {
    const { POST } = load("app/api/mcp/report-outcome/route", {
      "@/lib/mcp": { callMcpTool: async () => ({ structured: { recorded } }) },
    });
    const res = await POST(new Request(origin, {
      method: "POST", body: JSON.stringify({ merchant: "example", codeRef: "ref", outcome: "worked" }),
    }));
    assert.equal(res.status, recorded === true ? 200 : 500);
  }
});
