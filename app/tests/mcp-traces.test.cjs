// Run from app/ with node --test tests/mcp-traces.test.cjs
const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { renderToStaticMarkup } = require("react-dom/server");

function source(file) {
  return readFileSync(path.join(__dirname, "../src", file), "utf8");
}

// Use the project's TypeScript compiler without starting Next or loading .env.
function load(code, imports = {}) {
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  new Function("exports", "require", outputText)(
    exports, (id) => imports[id] ?? require(id)
  );
  return exports;
}

// Exercise the page's actual callbacks with a synchronous state setter.
function traceState() {
  const page = ts.createSourceFile("page.tsx", source("app/page.tsx"), ts.ScriptTarget.Latest);
  const home = page.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "HomePage");
  const callbacks = home.body.statements.filter(s => ts.isVariableStatement(s) &&
    s.declarationList.declarations.some(d => ["pushTrace", "pushTraces"].includes(d.name.getText(page))));
  assert.equal(callbacks.length, 2);
  return load(`
    let traces = [];
    const setTraces = update => { traces = update(traces); };
    const useCallback = fn => fn;
    ${callbacks.map(s => s.getText(page)).join("\n")}
    export { pushTrace, pushTraces };
    export const read = () => traces;
  `);
}

const promo = {
  id: "1797042082796-t5abx", server: "simplycodes", tool: "axioms_resolve_checkout",
  timestamp: "2026-12-11T20:00:00Z", latencyMs: 501, status: "ok", args: {},
  cached: false, promoCapImpact: true,
};

test("replayed IDs collapse, distinct calls survive, and batches stay unchanged", () => {
  const state = traceState();
  state.pushTrace(promo);
  const original = state.read();
  state.pushTrace({ ...promo, cached: true, promoCapImpact: false });
  assert.equal(state.read(), original);
  const repeat = { ...promo, id: "second" };
  const cached = { ...promo, id: "cache-hit", cached: true, promoCapImpact: false };
  const batch = Object.freeze([repeat, repeat, cached, promo]);
  state.pushTraces(batch);
  state.pushTraces(batch);
  assert.deepEqual(state.read(), [cached, repeat, promo]);
  const { McpTraceDrawer } = load(source("components/McpTraceDrawer.tsx"));
  const html = renderToStaticMarkup(McpTraceDrawer({ open: true, traces: state.read() }));
  assert.match(html, /2 live calls · 2 promo-cap calls used/);
});

test("a cached checkout delivered first on a new page counts zero calls", async () => {
  const store = new Map();
  const unstable_cache = fn => async key => {
    if (store.has(key)) return structuredClone(store.get(key));
    const value = await fn(key);
    store.set(key, structuredClone(value));
    return value;
  };
  const { cacheMcpResult } = load(source("lib/mcp.ts"), {
    "next/cache": { unstable_cache }, "./env": {},
  });
  let executions = 0;
  const lookup = cacheMcpResult(async () => {
    executions++;
    return { trace: promo };
  }, ["checkout"], { revalidate: 60 });
  const live = await lookup("shop");
  const replay = await lookup("shop");
  assert.equal(executions, 1);
  assert.equal(live.trace.cached, false);
  assert.equal(live.trace.promoCapImpact, true);
  assert.deepEqual(replay.trace, { ...promo, cached: true, promoCapImpact: false });
  const { McpTraceDrawer } = load(source("components/McpTraceDrawer.tsx"));
  const html = renderToStaticMarkup(McpTraceDrawer({ open: true, traces: [replay.trace] }));
  assert.match(html, /0 live calls · 0 promo-cap calls used/);
});

test("overlapping requests share one tool call while a later refresh gets a new ID", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    if (JSON.parse(options.body).method === "tools/call") calls++;
    return Response.json({ result: { structuredContent: { status: "ok" } } });
  });
  const { callMcpTool } = load(source("lib/mcp.ts"), {
    "next/cache": {},
    "./env": { getAxiomsConfig: () => ({ apiKey: "mock", dealsUrl: "https://example.invalid" }) },
  });
  const lookup = (forceRefresh = false) => callMcpTool(
    "simplycodes", promo.tool, { merchant: "shop" }, { useCache: true, forceRefresh }
  );
  const [first, shared] = await Promise.all([lookup(), lookup()]);
  const memory = await lookup();
  assert.equal(calls, 1);
  assert.equal(first.trace.id, shared.trace.id);
  assert.equal(memory.trace.cached, true);
  assert.equal(memory.trace.promoCapImpact, false);
  const next = await lookup(true);
  assert.equal(calls, 2);
  assert.notEqual(first.trace.id, next.trace.id);
  const state = traceState();
  state.pushTraces([first.trace, shared.trace, memory.trace, next.trace]);
  assert.equal(state.read().filter(t => !t.cached).length, calls);
  assert.equal(state.read().filter(t => t.promoCapImpact).length, calls);
});
