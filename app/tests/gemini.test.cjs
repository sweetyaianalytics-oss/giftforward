// Run with node --test tests/*.test.cjs. No environment files or Google calls.
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { renderToStaticMarkup } = require("react-dom/server");

function load(file, imports = {}) {
  const source = readFileSync(path.join(__dirname, "../src", file), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, id => imports[id] ?? require(id));
  return exports;
}

const { McpTraceDrawer } = load("components/McpTraceDrawer.tsx");
const drawer = traces => renderToStaticMarkup(McpTraceDrawer({ open: true, traces }));
const wish = { mode: "parse_wish", rawInput: "a building set at Target" };
const price = { mode: "price", title: "Building set", merchant: "target.com" };
const reply = (text, groundingMetadata) => Response.json({
  candidates: [{ content: { parts: [{ text }] }, groundingMetadata }],
});
const grounded = (text = "The set costs $29.99.", uri = "https://store.example/item") =>
  reply(text, {
    groundingChunks: [{ web: { uri } }],
    groundingSupports: [{ segment: { text }, groundingChunkIndices: [0, 0] }],
  });
const failure = status => Response.json({ error: { message: "private diagnostic" } }, { status });

function setup(t, responses, config = { GEMINI_PRICE_MODELS: "gemini-search" }, key = "fake-test-credential") {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const env = {
    getEnv: (name, fallback) => config[name] ?? fallback,
    getAxiomsConfig: () => ({ geminiApiKey: key }),
  };
  const { POST } = load("app/api/gemini/enrich/route.ts", {
    "@/lib/env": env,
    "@/lib/gemini": load("lib/gemini.ts", { "./env": env }),
    "@/lib/mcp": { inferKnownCategorySlug: () => "toys" },
  });
  return {
    requests,
    async run(input) {
      const response = await POST({ json: async () => input });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.doesNotMatch(JSON.stringify(result), /private diagnostic|fake-test-credential/);
      return result;
    },
  };
}

test("AI wishes keep structured fields and trace the model without recording the wish", async t => {
  const { run, requests } = setup(t, [reply('{"title":"Bricks","merchant":"target.com","estimatedPrice":22}')]);
  const result = await run(wish);
  assert.equal(result.modelUsed, "gemini-3-flash-preview");
  assert.equal(result.item.title, "Bricks");
  assert.equal(result.item.estimatedPrice, 22);
  assert.match(result.item.priceSourceLabel, /estimate/);
  assert.equal(requests[0].body.tools, undefined);
  assert.equal(result.traces[0].status, "success");
  assert.ok(!JSON.stringify(result.traces).includes(wish.rawInput));
});

test("price needs a citation on the amount and uses the configured fallback once", async t => {
  const { run, requests } = setup(t, [failure(404), grounded(), grounded()], {
    GEMINI_PRICE_MODELS: "gemini-first,gemini-first,gemini-second,gemini-third",
  });
  const { data, traces } = await run(price);
  assert.equal(data.modelUsed, "gemini-second");
  assert.equal(data.reportedPrice, "$29.99");
  assert.equal(data.sources.length, 1);
  assert.deepEqual(requests[0].body.tools, [{ google_search: {} }]);
  assert.deepEqual(traces.map(x => x.status), ["failed · model unavailable", "fallback success"]);
  assert.match(drawer(traces), /2 live calls · 0 promo-cap calls used/);
  await run(price);
  assert.equal(requests.length, 3);
  assert.match(requests[2].url, /gemini-second:/);
});

test("a quota error stops retries, respects cooldown and leaves wish parsing available", async t => {
  const { run, requests } = setup(t, [failure(429), reply('{"title":"Blocks"}')]);
  const first = await run(price);
  assert.equal(first.data.available, false);
  assert.match(first.data.notice, /limit/);
  assert.match(requests[0].url, /gemini-search:/);
  const second = await run(price);
  assert.equal(requests.length, 1);
  assert.equal(second.traces[0].local, true);
  const html = drawer([...first.traces, ...second.traces]);
  assert.match(html, /1 live calls · 0 promo-cap calls used/);
  assert.match(html, /failed · rate limited/);
  assert.match(html, /local fallback/);
  assert.equal((await run(wish)).item.title, "Blocks");
});

test("uncited, unrelated, estimated and unsafe results never become prices", async t => {
  const { run } = setup(t, [
    reply("$80"),
    reply("In stock. $80", {
      groundingChunks: [{ web: { uri: "https://store.example" } }],
      groundingSupports: [{ segment: { text: "In stock." }, groundingChunkIndices: [0] }],
    }),
    grounded("Estimated price $80"), grounded("$80", "javascript:void(0)"),
  ]);
  for (let i = 0; i < 4; i++) {
    const { data } = await run(price);
    assert.equal(data.available, false);
    assert.ok(!JSON.stringify(data).includes("$80"));
  }
});

test("missing credentials and malformed AI output use the local wish parser", async t => {
  const { run, requests } = setup(t, [], {}, "");
  const local = await run(wish);
  assert.equal(local.item.merchant, "target.com");
  assert.equal(local.traces[0].local, true);
  assert.equal((await run(price)).data.available, false);
  assert.equal(requests.length, 0);
  const bad = await setup(t, [reply("not JSON")]).run(wish);
  assert.equal(bad.item.title, local.item.title);
  assert.equal(bad.modelUsed, undefined);
});

test("authentication failures and timeouts stop without a second model attempt", async t => {
  const { run, requests } = setup(t, [failure(403), new DOMException("timeout", "TimeoutError")]);
  for (const reason of ["access denied", "timeout"]) {
    const { data, traces } = await run(price);
    assert.equal(data.available, false);
    assert.equal(traces[0].status, "failed · " + reason);
  }
  assert.equal(requests.length, 2);
});

test("without an opted-in Search model, price checking stays local even with a key", async t => {
  const { run, requests } = setup(t, [], {});
  const result = await run(price);
  assert.equal(requests.length, 0);
  assert.equal(result.data.available, false);
  assert.match(result.data.notice, /unavailable/);
  assert.match(drawer(result.traces), /0 live calls · 0 promo-cap calls used/);
});

test("the card separates estimates from cited prices and reopening uses a cached trace", async t => {
  const { run } = setup(t, [grounded()]);
  const response = await run(price);
  const traces = [];
  let index = 0;
  const state = [];
  const { RegistryCard } = load("components/RegistryCard.tsx", {
    react: { useState(initial) {
      const slot = index++;
      if (!(slot in state)) state[slot] = initial;
      return [state[slot], value => { state[slot] = value; }];
    } },
    "@/lib/http": load("lib/http.ts"),
    "@/lib/value-signal": { evaluateGiftValue: () => ({ status: "scanning" }) },
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json(calls === 1 ? { data: { available: false } } : response);
  });
  function card() {
    index = 0;
    return RegistryCard({
      item: { ...price, estimatedPrice: 45 }, onTrace: trace => traces.push(trace),
    });
  }
  function button(node) {
    if (Array.isArray(node)) return node.map(button).find(Boolean);
    if (!node?.props) return;
    if (node.type === "button" && node.props.children?.[0] === "Check price") return node;
    return button(node.props.children);
  }
  const click = () => button(card()).props.onClick();
  await click();
  assert.match(renderToStaticMarkup(card()), /Gift list estimate · \$45 \(unverified\)/);
  await click(); // close
  await click(); // retry
  assert.match(renderToStaticMarkup(card()), /Search result · \$29.99/);
  await click();
  await click();
  assert.equal(calls, 2);
  assert.deepEqual(traces.map(x => x.cached), [false, true]);
  assert.notEqual(traces[0].id, traces[1].id);
  assert.match(drawer(traces), /1 live calls · 0 promo-cap calls used/);
});

test("Retry-After pauses requests until the indicated time", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { run, requests } = setup(t, [
    Response.json({}, { status: 429, headers: { "retry-after": "120" } }),
    grounded(),
  ]);
  await run(price);
  now += 90_000;
  await run(price);
  assert.equal(requests.length, 1);
  now += 31_000;
  assert.equal((await run(price)).data.available, true);
  assert.equal(requests.length, 2);
});
