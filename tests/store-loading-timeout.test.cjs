const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const turn = () => new Promise(setImmediate);
const plain = value => JSON.parse(JSON.stringify(value));
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => {resolve = done; reject = fail;});
  return {promise, resolve, reject};
}

function fakeClock() {
  let time = 0, nextId = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay) {
      const id = ++nextId;
      timers.set(id, {callback, at: time + delay});
      return id;
    },
    clearTimeout(id) {timers.delete(id);},
    async advance(milliseconds) {
      const end = time + milliseconds;
      for (;;) {
        const pending = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!pending) break;
        time = pending[1].at;
        timers.delete(pending[0]);
        pending[1].callback();
        await turn();
      }
      time = end;
      await turn();
    },
    get pending() {return timers.size;},
  };
}

function compile(code, globals = {}, filename = 'test-runtime.ts') {
  const module = {exports: {}};
  const javascript = ts.transpileModule(code, {fileName: filename, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  }}).outputText;
  vm.runInNewContext(javascript, {module, exports: module.exports, Error, AbortController, Date, console, ...globals}, {filename});
  return module.exports;
}

function runtime(clock = fakeClock()) {
  const globals = {setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout};
  return {
    ...compile(fs.readFileSync(path.join(root, 'lib/supabase/refresh-queue.ts'), 'utf8'), globals),
    ...compile(fs.readFileSync(path.join(root, 'lib/supabase/fetch-all.ts'), 'utf8'), globals),
    ...compile(fs.readFileSync(path.join(root, 'lib/dashboard-cash-summary.ts'), 'utf8'), globals),
    clock,
  };
}

test('the default read deadline ends a non-abortable pending request at 30 seconds', async () => {
  const {READ_TIMEOUT_MS, createTableLoader, clock} = runtime();
  assert.equal(READ_TIMEOUT_MS, 30000);
  const load = createTableLoader();
  let signal, settled = false;
  const resultPromise = load('customers', true, value => {
    signal = value;
    return new Promise(() => {}); // Includes auth/transport waits that ignore abort.
  });
  resultPromise.then(() => {settled = true;});
  await turn();
  assert.ok(signal instanceof AbortSignal);
  await clock.advance(29999);
  assert.equal(settled, false);
  assert.equal(signal.aborted, false);
  await clock.advance(1);
  const result = await resultPromise;
  assert.equal(settled, true);
  assert.equal(signal.aborted, true);
  assert.equal(result.data, null);
  assert.ok(result.error?.message);
  assert.equal(clock.pending, 0);
});

test('successful reads clear their deadlines and cached reads preserve the same snapshot', async () => {
  const {createTableLoader, clock} = runtime();
  const load = createTableLoader({timeoutMs: 50});
  let calls = 0, signal;
  const result = await load('customers', true, value => {
    calls += 1; signal = value;
    return Promise.resolve({data: [{id: 'current'}], error: null});
  });
  assert.equal(clock.pending, 0);
  assert.equal(signal.aborted, false);
  const cached = await load('customers', false, () => {throw new Error('Cache should avoid this read');});
  assert.equal(cached, result);
  assert.equal(calls, 1);
  await clock.advance(100);
  assert.equal(signal.aborted, false);
});

for (const failure of ['synchronous throw', 'promise rejection']) {
  test(`${failure} returns a read error, evicts old cache and permits a fresh retry`, async () => {
    const {createTableLoader, clock} = runtime();
    const load = createTableLoader({timeoutMs: 20});
    await load('customers', true, async () => ({data: [{id: 'old'}], error: null}));
    const failed = await load('customers', true, () => {
      if (failure === 'synchronous throw') throw new Error('read disconnected');
      return Promise.reject(new Error('read disconnected'));
    });
    assert.equal(failed.data, null);
    assert.match(failed.error.message, /read disconnected/);
    assert.equal(clock.pending, 0);
    const fresh = await load('customers', false, async () => ({data: [{id: 'fresh'}], error: null}));
    assert.equal(fresh.data[0].id, 'fresh');
    assert.equal(await load('customers', false, () => {throw new Error('Unexpected fetch');}), fresh);
  });
}

test('a timed-out response arriving after retry cannot replace the newer cached result', async () => {
  const {createTableLoader, clock} = runtime();
  const load = createTableLoader({timeoutMs: 20});
  const old = deferred();
  const expired = load('customers', true, () => old.promise);
  await turn(); await clock.advance(20);
  assert.ok((await expired).error);
  const fresh = await load('customers', false, async () => ({data: [{id: 'fresh'}], error: null}));
  old.resolve({data: [{id: 'late-old'}], error: null});
  await turn();
  assert.equal(await load('customers', false, () => {throw new Error('Unexpected fetch');}), fresh);
  assert.equal(fresh.data[0].id, 'fresh');
  assert.equal(clock.pending, 0);
});

test('concurrent forced reads cannot let the older request overwrite the newer table cache', async () => {
  const {createTableLoader} = runtime();
  const load = createTableLoader({timeoutMs: 20}), old = deferred();
  const older = load('customers', true, () => old.promise);
  const fresh = await load('customers', true, async () => ({data: [{id: 'newer'}], error: null}));
  old.resolve({data: [{id: 'older'}], error: null});
  await older;
  const cached = await load('customers', false, () => {throw new Error('Unexpected fetch');});
  assert.equal(cached, fresh);
  assert.equal(cached.data[0].id, 'newer');
});

test('a queued refresh proceeds after a timeout and the queue remains usable for later retries', async () => {
  const {createRefreshQueue, createTableLoader, clock} = runtime();
  const load = createTableLoader({timeoutMs: 20}), blocked = deferred(), results = [];
  let calls = 0;
  const refresh = createRefreshQueue(async () => {
    calls += 1;
    results.push(await load('customers', true, () => calls === 1 ? blocked.promise : Promise.resolve({data: [{id: `retry-${calls}`}], error: null})));
  });
  const first = refresh();
  await turn();
  const trailing = refresh(['customers']);
  assert.equal(first, trailing);
  await clock.advance(20); await first;
  assert.equal(calls, 2);
  assert.ok(results[0].error);
  assert.equal(results[1].data[0].id, 'retry-2');
  await refresh();
  assert.equal(results[2].data[0].id, 'retry-3');
  blocked.resolve({data: [{id: 'expired'}], error: null});
  await turn();
  assert.equal(calls, 3);
  assert.equal(clock.pending, 0);
});

test('paging uses the supplied signal on every page and preserves count-aware full-row reads', async () => {
  const {fetchAllRows} = runtime(), controller = new AbortController();
  const signals = [], offsets = [];
  const rows = [{id: 'one'}, {id: 'two'}, {id: 'three'}];
  const result = await fetchAllRows(first => {
    const query = {
      abortSignal(signal) {signals.push(signal); return query;},
      range: async from => {offsets.push(from); return {data: rows.slice(from, from + 1), count: first ? rows.length : null, error: null};},
    };
    return query;
  }, 500, controller.signal);
  assert.deepEqual(plain(result.data), rows);
  assert.deepEqual(offsets, [0, 1, 2]);
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal === controller.signal));
});

test('aborting before paging avoids any query and aborting an in-flight later page discards partial rows', async () => {
  const {fetchAllRows} = runtime();
  const alreadyAborted = new AbortController(); alreadyAborted.abort();
  let calls = 0;
  const empty = await fetchAllRows(() => {calls += 1; throw new Error('Must not query after abort');}, 500, alreadyAborted.signal);
  assert.equal(calls, 0);
  assert.equal(empty.data, null);
  assert.ok(empty.error);
  const controller = new AbortController(), pendingPage = deferred(), signals = [];
  const pending = fetchAllRows(first => {
    const query = {
      abortSignal(signal) {signals.push(signal); return query;},
      range: async () => {calls += 1; return first ? {data: [{id: 'partial'}], count: 3, error: null} : pendingPage.promise;},
    };
    return query;
  }, 500, controller.signal);
  await turn();
  assert.equal(calls, 2);
  controller.abort();
  pendingPage.resolve({data: [{id: 'late-page'}, {id: 'last'}], error: null});
  const aborted = await pending;
  assert.equal(aborted.data, null, 'partial rows are not a valid completed snapshot');
  assert.ok(aborted.error);
  assert.equal(calls, 2);
  assert.ok(signals.every(signal => signal === controller.signal));
});

function snapshotHarness({pendingTable, pendingRpc = false, unexpectedLoaderError = false} = {}) {
  const api = runtime(), blocked = deferred(), states = {Loading: true, Error: null, Initialized: false};
  const setters = {}, requests = [], querySignals = [], rpcSignals = [];
  const names = ['Customers', 'Payments', 'Repayments', 'Lenders', 'Posts', 'Settlements', 'MetaLeads', 'AdditionalContracts', 'Recoveries', 'RecoveryAllocations', 'RecoverySplits', 'RecoveryRefunds', 'DashboardCashSummary', 'DashboardCashError'];
  for (const name of names) states[name] = name.startsWith('DashboardCash') ? null : [];
  for (const name of [...names, 'Loading', 'Error', 'Initialized']) setters['set' + name] = update => {
    states[name] = typeof update === 'function' ? update(states[name]) : update;
  };
  let blockTable = pendingTable, blockRpc = pendingRpc;
  const raw = {customers: [{id: 'fresh', name: '현재 고객', contract_amount: 1000}]};
  const summary = {company: [{paidDate: '2026-12-17', inflow: 1000, outflow: 0, net: 1000}], assigned: []};
  const supabase = {
    from(table) {
      const query = {
        select: () => query, is: () => query, order: () => query,
        abortSignal(signal) {querySignals.push({table, signal}); return query;},
        range: async (from, to) => {
          requests.push(table);
          if (table === blockTable) return blocked.promise;
          const rows = raw[table] || [];
          return {data: rows.slice(from, to + 1), count: rows.length, error: null};
        },
      };
      return query;
    },
    rpc(name) {
      assert.equal(name, 'get_dashboard_cash_summary', 'only the read-only aggregate is allowed');
      const request = {
        abortSignal(signal) {rpcSignals.push(signal); return request;},
        then(resolve, reject) {return (blockRpc ? blocked.promise : Promise.resolve({data: summary, error: null})).then(resolve, reject);},
      };
      return request;
    },
  };
  const storeSource = fs.readFileSync(path.join(root, 'components/store.tsx'), 'utf8');
  const ast = ts.createSourceFile('store.tsx', storeSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'loadSnapshot') callback = node.initializer.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(callback);
  const loadTable = unexpectedLoaderError ? () => {throw new Error('unexpected loader setup failure');} : api.createTableLoader();
  const {snapshot} = compile('const snapshot = ' + callback.getText(ast) + ';exports.snapshot = snapshot;', {
    ...api, ...setters, supabase, loadTable,
    initializedRef: {current: false}, n: value => Number(value || 0), date: value => String(value || '').slice(0, 10),
  });
  return {
    ...api, states, raw, blocked, querySignals, rpcSignals, requests,
    refresh: api.createRefreshQueue(snapshot),
    unblock() {blockTable = undefined; blockRpc = false;},
  };
}

test('actual initial store request timeout releases loading, permits retry, and ignores late old rows and cache writes', async () => {
  const screen = snapshotHarness({pendingTable: 'customers'});
  const first = screen.refresh(); await turn();
  assert.equal(screen.states.Loading, true);
  await screen.clock.advance(29999);
  assert.equal(screen.states.Loading, true);
  await screen.clock.advance(1); await first;
  assert.equal(screen.states.Loading, false);
  assert.ok(screen.states.Error);
  assert.equal(screen.states.Initialized, false);
  assert.equal(screen.states.Customers.length, 0);
  assert.ok(screen.querySignals.find(row => row.table === 'customers')?.signal.aborted);
  screen.unblock();
  await screen.refresh();
  assert.equal(screen.states.Loading, false);
  assert.equal(screen.states.Error, null);
  assert.equal(screen.states.Initialized, true);
  assert.equal(screen.states.Customers[0].id, 'fresh');
  const current = screen.states.Customers;
  screen.blocked.resolve({data: [{id: 'late-old', name: '늦은 고객'}], count: 1, error: null});
  await turn();
  assert.equal(screen.states.Customers, current);
  await screen.refresh(['repayment_schedules']);
  assert.equal(screen.states.Customers, current, 'a narrow refresh also sees the fresh cached customers');
  assert.equal(screen.clock.pending, 0);
});

test('a never-settling dashboard RPC cannot keep the initial store loading or overwrite a successful retry', async () => {
  const screen = snapshotHarness({pendingRpc: true});
  const pending = screen.refresh(); await turn();
  await screen.clock.advance(30000); await pending;
  assert.equal(screen.states.Loading, false);
  assert.equal(screen.states.Error, null);
  assert.equal(screen.states.Initialized, true);
  assert.equal(screen.states.Customers[0].id, 'fresh');
  assert.equal(screen.states.DashboardCashSummary, null);
  assert.ok(screen.states.DashboardCashError);
  assert.ok(screen.rpcSignals[0]?.aborted);
  screen.unblock(); await screen.refresh();
  assert.equal(screen.states.DashboardCashError, null);
  const current = screen.states.DashboardCashSummary;
  assert.equal(current.company[0].net, 1000);
  screen.blocked.resolve({data: {company: [{paidDate: '2026-12-17', inflow: 999, outflow: 0, net: 999}], assigned: []}, error: null});
  await turn();
  assert.equal(screen.states.DashboardCashSummary, current);
  await screen.refresh(['repayment_schedules']);
  assert.equal(screen.states.DashboardCashSummary, current);
  assert.equal(screen.clock.pending, 0);
});

test('an unexpected store loader exception still ends loading and exposes a retryable initial error', async () => {
  const screen = snapshotHarness({unexpectedLoaderError: true});
  await screen.refresh();
  assert.equal(screen.states.Loading, false);
  assert.equal(screen.states.Initialized, false);
  assert.match(screen.states.Error, /unexpected loader setup failure/);
});

test('automatic polling and realtime cannot restart a failed initial load before the user retries successfully', async () => {
  const clock = fakeClock(), initializedRef = {current: false};
  const refreshes = [], subscriptions = new Map(), documentEvents = new Map();
  let poll;
  const source = fs.readFileSync(path.join(root, 'components/store.tsx'), 'utf8');
  const ast = ts.createSourceFile('store.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useEffect' && node.arguments[0].getText(ast).includes('const realtimeTables=')) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast); assert.ok(effect, 'the actual provider automatic refresh effect is present');
  const channel = {
    on(_event, filter, handler) {subscriptions.set(filter.table, handler); return channel;},
    subscribe() {},
  };
  const {start} = compile('const start = ' + effect.getText(ast) + ';exports.start = start;', {
    initializedRef, supabase: {channel: () => channel, removeChannel() {}},
    refresh: async tables => {refreshes.push(tables);},
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    CustomEvent: class {constructor(type, options) {this.type = type; this.detail = options.detail;}},
    document: {visibilityState: 'visible', activeElement: null, querySelector: () => null,
      addEventListener: (event, handler) => documentEvents.set(event, handler), removeEventListener() {}},
    window: {setInterval: callback => {poll = callback; return 1;}, clearInterval() {}, dispatchEvent() {}, addEventListener() {}, removeEventListener() {}},
  });
  const cleanup = start();
  assert.equal(typeof poll, 'function');
  poll();
  documentEvents.get('visibilitychange')();
  subscriptions.get('customers')({table: 'customers', eventType: 'UPDATE'});
  await clock.advance(250);
  assert.deepEqual(refreshes, [], 'an initial timeout/error remains available for explicit retry');
  initializedRef.current = true;
  poll(); await turn();
  assert.equal(refreshes.length, 1);
  assert.equal(refreshes[0], undefined, 'successful initialization restores full fallback polls');
  subscriptions.get('customers')({table: 'customers', eventType: 'UPDATE'});
  await clock.advance(250);
  assert.deepEqual(plain(refreshes[1]), ['customers']);
  cleanup();
});
