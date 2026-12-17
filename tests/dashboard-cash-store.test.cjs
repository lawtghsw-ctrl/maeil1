const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');

const root = path.resolve(__dirname, '..');
const clean = value => JSON.parse(JSON.stringify(value));
const day = (paidDate, inflow, outflow = 0) => ({paidDate, inflow, outflow, net: inflow - outflow});
const payload = () => ({
  company: [day('2026-10-03', 11599), day('2026-10-20', 0, 50)],
  assigned: [day('2026-10-03', 700), day('2026-10-20', 0, 50)],
});

function loadTypeScript(relative, overrides = {}, cache = new Map()) {
  const filename = path.resolve(root, relative);
  if (cache.has(filename)) return cache.get(filename).exports;
  const module = {exports: {}};
  cache.set(filename, module);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {fileName: filename, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  }}).outputText;
  const localRequire = request => {
    if (Object.hasOwn(overrides, request)) return overrides[request];
    if (request.startsWith('@/')) return loadTypeScript(request.slice(2) + '.ts', overrides, cache);
    if (request.startsWith('.')) return loadTypeScript(path.relative(root, path.resolve(path.dirname(filename), request + '.ts')), overrides, cache);
    return require(request);
  };
  vm.runInNewContext(output, {module, exports: module.exports, require: localRequire, Date, Error, console, AbortController, setTimeout, clearTimeout, ...overrides.$globals}, {filename});
  return module.exports;
}

const helpers = loadTypeScript('lib/dashboard-cash-summary.ts');

test('cash aggregate preserves separate company and assigned scopes and sums inclusive date ranges', () => {
  const input = payload(), before = JSON.stringify(input);
  const parsed = helpers.parseDashboardCashSummary(input);
  assert.deepEqual(clean(parsed), input);
  assert.deepEqual(clean(helpers.summarizeDashboardCash(parsed.company, '2026-10-01', '2026-10-31')), {inflow: 11599, outflow: 50, net: 11549});
  assert.deepEqual(clean(helpers.summarizeDashboardCash(parsed.assigned, '2026-10-01', '2026-10-15')), {inflow: 700, outflow: 0, net: 700});
  assert.deepEqual(clean(helpers.summarizeDashboardCash(parsed.assigned, '2026-10-16', '2026-10-31')), {inflow: 0, outflow: 50, net: -50});
  assert.deepEqual(clean(helpers.summarizeDashboardCash(parsed.assigned, '2026-10-03', '2026-10-03')), {inflow: 700, outflow: 0, net: 700});
  assert.deepEqual(clean(helpers.summarizeDashboardCash(parsed.assigned, '2026-11-01', '2026-11-30')), {inflow: 0, outflow: 0, net: 0});
  assert.deepEqual(clean(helpers.parseDashboardCashSummary({company: [], assigned: []})), {company: [], assigned: []});
  assert.equal(JSON.stringify(input), before);
});

test('malformed cash RPC payloads are rejected instead of becoming believable zero amounts', () => {
  const invalidDays = [null, 'not a row', {},
    {...day('2026-10-03', 1), inflow: '1'},
    {...day('2026-10-03', 1), inflow: NaN},
    {...day('2026-10-03', 1), outflow: Infinity},
    {...day('2026-10-03', 1), net: -Infinity},
    day('2026-10-03', -1), day('2026-10-03', 0, -1),
    {...day('2026-10-03', 700, 50), net: 700},
    day('2026-2-03', 1), day('2026-02-30', 1), day('2026-99-99', 1), day('0000-01-01', 1),
  ];
  for (const value of [null, undefined, [], {}, {company: []}, {assigned: []}, {company: {}, assigned: []}, {company: [], assigned: null}]) {
    assert.throws(() => helpers.parseDashboardCashSummary(value));
  }
  for (const invalid of invalidDays) {
    assert.throws(() => helpers.parseDashboardCashSummary({company: [invalid], assigned: []}));
    assert.throws(() => helpers.parseDashboardCashSummary({company: [], assigned: [invalid]}));
  }
  assert.throws(() => helpers.parseDashboardCashSummary({company: [day('2026-10-03', 1), day('2026-10-03', 2)], assigned: []}));
  assert.equal(helpers.parseDashboardCashSummary({company: [day('2024-02-29', 1)], assigned: []}).company.length, 1);
});

function storeHarness(initialReply = {data: payload(), error: null}) {
  const slots = [], effects = new Map(), timers = new Map(), intervals = new Map();
  const handlers = new Map(), tableReads = [], rpcCalls = [], writes = [];
  let hook = 0, timerId = 0, reply = initialReply;
  const tables = {customers: [{id: 'mine', name: '합성 고객', sales_manager: '내 담당자', registered_at: '2026-10-01'}], settlement_entries: []};
  const stateHook = initial => {
    const index = hook++;
    if (!slots[index]) {
      const slot = {value: typeof initial === 'function' ? initial() : initial};
      slot.set = value => {slot.value = typeof value === 'function' ? value(slot.value) : value;};
      slots[index] = slot;
    }
    return [slots[index].value, slots[index].set];
  };
  const memoHook = (create, dependencies) => {
    const index = hook++, prior = slots[index];
    if (!prior || !dependencies || dependencies.some((value, at) => !Object.is(value, prior.dependencies?.[at]))) {
      slots[index] = {value: create(), dependencies};
    }
    return slots[index].value;
  };
  const hooks = {
    __esModule: true, default: React, createContext: () => ({Provider: 'store-context'}),
    useState: stateHook, useMemo: memoHook, useCallback: (callback, dependencies) => memoHook(() => callback, dependencies),
    useRef: initial => memoHook(() => ({current: initial}), []),
    useEffect(callback, dependencies) {effects.set(hook++, {callback, dependencies});},
    useContext() {throw new Error('Harness reads provider value directly');},
  };
  const failWrite = name => {writes.push(name); throw new Error('Read-only dashboard test attempted a write');};
  const client = {
    from(table) {
      tableReads.push(table);
      const query = {select: () => query, is: () => query, order: () => query,
        range: async (from, to) => {const rows = tables[table] || []; return {data: rows.slice(from, to + 1), count: rows.length, error: null};},
        insert: () => failWrite('insert'), update: () => failWrite('update'), delete: () => failWrite('delete'), upsert: () => failWrite('upsert'),
      };
      return query;
    },
    async rpc(name, args) {
      rpcCalls.push({name, args});
      assert.equal(name, 'get_dashboard_cash_summary', 'dashboard refresh can only call the read-only aggregate');
      assert.equal(args, undefined, 'company/employee scope is derived by the server, never supplied by the browser');
      return typeof reply === 'function' ? reply() : reply;
    },
    channel() {
      const channel = {on: (_event, filter, handler) => {handlers.set(filter.table, handler); return channel;}, subscribe() {return channel;}};
      return channel;
    }, removeChannel() {},
  };
  const globals = {
    setTimeout: callback => {const id = ++timerId; timers.set(id, callback); return id;}, clearTimeout: id => timers.delete(id),
    CustomEvent: class {constructor(type, options) {this.type = type; this.detail = options.detail;}},
    document: {visibilityState: 'visible', activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {}},
    window: {setInterval: callback => {const id = ++timerId; intervals.set(id, callback); return id;}, clearInterval: id => intervals.delete(id),
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {}},
  };
  const {AdminStoreProvider} = loadTypeScript('components/store.tsx', {
    react: hooks, '@/lib/supabase/client': {createClient: () => client},
    '@/lib/supabase/retryable-save': {createRetryableSave: () => () => failWrite('finance RPC')},
    $globals: globals,
  });
  const render = () => {hook = 0; return AdminStoreProvider({children: 'dashboard'}).props.value;};
  render();
  const flush = async () => {for (const [id, callback] of [...timers]) {timers.delete(id); callback();} await new Promise(setImmediate);};
  return {render, tableReads, rpcCalls, writes, tables,
    reply(value) {reply = value;},
    async refresh(tables) {await render().refresh(tables); return render();},
    mountRealtime() {
      const live = [...effects.values()].find(effect => effect.callback.toString().includes('realtimeTables'));
      assert.ok(live, 'actual provider realtime effect exists');
      live.callback();
    },
    async event(table) {assert.ok(handlers.has(table), table); handlers.get(table)({table, eventType: 'UPDATE'}); await flush(); return render();},
    async poll() {assert.equal(intervals.size, 1); [...intervals.values()][0](); await flush(); return render();},
  };
}

test('actual provider loads the read-only aggregate even when raw settlements are empty under staff RLS', async () => {
  const harness = storeHarness();
  const store = await harness.refresh();
  assert.equal(store.loading, false);
  assert.equal(store.error, null);
  assert.equal(store.dashboardCashError, null);
  assert.deepEqual(clean(store.dashboardCashSummary), payload());
  assert.equal(store.settlements.length, 0);
  assert.equal(store.customers[0].name, '합성 고객');
  assert.equal(harness.rpcCalls.length, 1);
  assert.deepEqual(harness.writes, []);
});

test('cash RPC shares the table cache and refreshes for source cash, settlement, refund, customer changes and full polls', async () => {
  const harness = storeHarness();
  await harness.refresh();
  await harness.refresh(['repayment_schedules']);
  assert.equal(harness.rpcCalls.length, 1, 'unrelated repayment reads reuse the aggregate');
  for (const table of ['settlement_entries', 'recovery_refunds', 'customers', 'payment_schedules', 'recoveries']) {
    const next = payload(); next.company[0] = day('2026-10-03', 11599 + harness.rpcCalls.length);
    harness.reply({data: next, error: null});
    const before = harness.rpcCalls.length;
    const store = await harness.refresh([table]);
    assert.equal(harness.rpcCalls.length, before + 1, table);
    assert.deepEqual(clean(store.dashboardCashSummary), next);
  }
  harness.mountRealtime();
  let before = harness.rpcCalls.length;
  await harness.event('settlement_entries'); assert.equal(harness.rpcCalls.length, before + 1);
  before = harness.rpcCalls.length;
  await harness.event('recovery_refunds'); assert.equal(harness.rpcCalls.length, before + 1);
  before = harness.rpcCalls.length;
  await harness.event('customers'); assert.equal(harness.rpcCalls.length, before + 1);
  for (const table of ['payment_schedules', 'recoveries']) {
    before = harness.rpcCalls.length;
    await harness.event(table);
    assert.equal(harness.rpcCalls.length, before + 1, `${table} refreshes cash even when settlement-entry realtime is hidden by RLS`);
  }
  before = harness.rpcCalls.length;
  await harness.poll(); assert.equal(harness.rpcCalls.length, before + 1);
  assert.deepEqual(harness.writes, []);
});

for (const [label, failure] of [
  ['database refusal', {data: null, error: {message: 'aggregate denied'}}],
  ['null response', {data: null, error: null}],
  ['malformed response', {data: {company: [], assigned: 'invalid'}, error: null}],
  ['transport rejection', () => {throw new Error('transport disconnected');}],
]) test(`${label} clears stale cash totals without preventing the rest of the store from loading`, async () => {
  const harness = storeHarness();
  await harness.refresh();
  harness.reply(failure);
  harness.tables.customers = [{id: 'new', name: '새 고객', sales_manager: '내 담당자'}];
  const store = await harness.refresh(['customers']);
  assert.equal(store.loading, false);
  assert.equal(store.error, null);
  assert.equal(store.dashboardCashSummary, null);
  assert.ok(store.dashboardCashError);
  assert.equal(store.customers[0].name, '새 고객');
  harness.reply({data: payload(), error: null});
  const recovered = await harness.refresh();
  assert.deepEqual(clean(recovered.dashboardCashSummary), payload());
  assert.equal(recovered.dashboardCashError, null);
  assert.equal(recovered.error, null);
  assert.deepEqual(harness.writes, []);
});

test('a first-load RPC outage still publishes customer data and a clear cash error instead of blocking the application', async () => {
  const harness = storeHarness(() => {throw new Error('initial transport outage');});
  const store = await harness.refresh();
  assert.equal(store.loading, false);
  assert.equal(store.error, null);
  assert.equal(store.customers.length, 1);
  assert.equal(store.dashboardCashSummary, null);
  assert.match(store.dashboardCashError, /initial transport outage/);
  assert.deepEqual(harness.writes, []);
});
