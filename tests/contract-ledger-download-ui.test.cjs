const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const jsx = require('react/jsx-runtime');

const compiled = ts.transpileModule(fs.readFileSync('components/contract-ledger-download.tsx', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const planModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync('lib/schedule-plans.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText, { module: planModule, exports: planModule.exports, require, Date });

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children)];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('');
  if (!tree || typeof tree === 'boolean') return '';
  return typeof tree === 'object' ? text(tree.props?.children) : String(tree);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function screen() {
  const hooks = [], effects = [], requests = [], exports = [];
  let cursor = 0, dirty = true, mounted = true, tree;
  const page = { viewer: { name: '합성 직원', role: 'STAFF' },
    respond: async request => ({ ok: true, json: async () => ({ ...JSON.parse(request.body), viewerName: page.viewer.name, viewerRole: page.viewer.role, customers: [], payments: [], recoveries: [], allocations: [], additionalContracts: [] }) }),
    generate: async () => {}, requests, exports,
  };
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [hooks[index].value, value => { if (mounted) { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value; dirty = true; } }];
    },
    useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial }; },
    useEffect(effect, dependencies) {
      const index = cursor++, previous = hooks[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        hooks[index] = { dependencies, cleanup: previous?.cleanup };
        effects.push(() => { hooks[index].cleanup?.(); hooks[index].cleanup = effect(); });
      }
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, AbortController, Error, Date, Intl,
    fetch: async (url, request) => { assert.equal(url, '/api/contracts/ledger'); requests.push(request); return page.respond(request); },
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return jsx;
      if (name === 'lucide-react') return { Download: 'Download' };
      if (name === '@/components/ui') return { Button: 'Button', Modal: 'Modal' };
      if (name === '@/components/role-provider') return { useRole: () => page.viewer };
      if (name === '@/lib/schedule-plans') return planModule.exports;
      if (name === '@/lib/contract-ledger-excel') return { downloadContractLedger: async (source, current) => { exports.push({ source, current }); return page.generate(source, current); } };
      throw new Error('Unexpected dependency: ' + name);
    },
  });
  page.render = () => {
    assert.ok(mounted);
    let rounds = 0;
    do {
      dirty = false; cursor = 0; tree = module.exports.ContractLedgerDownload();
      effects.splice(0).forEach(effect => effect());
      assert.ok(rounds++ < 15, 'render should settle');
    } while (dirty);
    return tree;
  };
  page.button = label => { const found = nodes(page.render()).find(node => node.type === 'Button' && text(node) === label); assert.ok(found, label); return found; };
  page.modal = () => nodes(page.render()).find(node => node.type === 'Modal');
  page.input = label => nodes(page.render()).find(node => node.type === 'input' && node.props['aria-label'] === label);
  page.period = (start = '2026-10-01', end = '2026-10-31') => {
    page.input('원장 입금 시작일').props.onChange({ target: { value: start } });
    page.input('원장 입금 종료일').props.onChange({ target: { value: end } });
  };
  page.open = () => page.button('원장 다운').props.onClick();
  page.start = () => page.button('엑셀 다운로드').props.onClick();
  page.close = () => { mounted = false; hooks.forEach(hook => hook?.cleanup?.()); };
  page.render();
  return page;
}

test('the selected period is sent once and a verified response generates the workbook and closes the dialog', async () => {
  const page = screen();
  try {
    page.open(); assert.equal(page.modal().props.open, true);
    page.period();
    await page.start();
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].method, 'POST');
    assert.equal(page.requests[0].credentials, 'same-origin');
    assert.deepEqual(JSON.parse(page.requests[0].body), { start: '2026-10-01', end: '2026-10-31' });
    assert.equal(page.exports.length, 1);
    assert.equal(page.exports[0].source.viewerName, '합성 직원');
    assert.equal(page.modal().props.open, false);
  } finally { page.close(); }
});

test('invalid dates and reversed periods fail before fetching, and server errors remain retryable', async () => {
  const page = screen();
  try {
    page.open();
    for (const [start, end] of [['2026-02-30', '2026-10-31'], ['', '2026-10-31'], ['2026-11-01', '2026-10-31']]) {
      page.period(start, end); await page.start();
      assert.match(text(page.render()), /시작일과 종료일/);
    }
    assert.equal(page.requests.length, 0);
    page.period();
    page.respond = async () => ({ ok: false, json: async () => ({ error: '합성 조회 실패' }) });
    await page.start();
    assert.match(text(page.render()), /합성 조회 실패/);
    assert.equal(page.modal().props.open, true);
    assert.equal(page.button('엑셀 다운로드').props.disabled, false);
    page.respond = async request => ({ ok: true, json: async () => ({ ...JSON.parse(request.body), viewerName: page.viewer.name, viewerRole: page.viewer.role }) });
    await page.start();
    assert.equal(page.exports.length, 1);
    assert.equal(page.modal().props.open, false);
  } finally { page.close(); }
});

test('pending work disables controls and the synchronous latch rejects double clicks', async () => {
  const page = screen(), response = deferred();
  try {
    page.open(); page.period(); page.respond = () => response.promise;
    const click = page.button('엑셀 다운로드').props.onClick;
    const first = click(), second = click();
    assert.equal(page.requests.length, 1);
    assert.equal(page.button('원장 생성 중…').props.disabled, true);
    assert.equal(page.input('원장 입금 시작일').props.disabled, true);
    assert.equal(page.input('원장 입금 종료일').props.disabled, true);
    page.modal().props.onClose(); assert.equal(page.modal().props.open, true);
    response.resolve({ ok: true, json: async () => ({ start: '2026-10-01', end: '2026-10-31', viewerName: page.viewer.name, viewerRole: page.viewer.role }) });
    await Promise.all([first, second]);
    assert.equal(page.exports.length, 1);
  } finally { page.close(); }
});

test('workbook failure keeps the chosen period and allows a fresh download attempt', async () => {
  const page = screen();
  try {
    page.open(); page.period();
    page.generate = async () => { throw new Error('합성 엑셀 생성 실패'); };
    await page.start();
    assert.match(text(page.render()), /합성 엑셀 생성 실패/);
    assert.equal(page.modal().props.open, true);
    assert.equal(page.input('원장 입금 시작일').props.value, '2026-10-01');
    assert.equal(page.input('원장 입금 종료일').props.value, '2026-10-31');
    assert.equal(page.button('엑셀 다운로드').props.disabled, false);
    assert.equal(page.exports[0].current(), false);
    page.generate = async () => {};
    await page.start();
    assert.equal(page.requests.length, 2);
    assert.equal(page.exports.length, 2);
    assert.equal(page.modal().props.open, false);
  } finally { page.close(); }
});

test('response identity and period mismatches never reach workbook generation', async () => {
  for (const patch of [{ viewerName: '다른 직원' }, { viewerRole: 'ADMIN' }, { start: '2026-09-01' }, { end: '2026-11-30' }]) {
    const page = screen();
    try {
      page.open(); page.period();
      page.respond = async () => ({ ok: true, json: async () => ({ start: '2026-10-01', end: '2026-10-31', viewerName: page.viewer.name, viewerRole: page.viewer.role, ...patch }) });
      await page.start();
      assert.equal(page.exports.length, 0);
      assert.match(text(page.render()), /조회 계정이나 기간이 변경/);
    } finally { page.close(); }
  }
});

test('identity changes and unmount abort pending fetches and discard late responses', async () => {
  for (const change of ['name', 'role', 'unmount']) {
    const page = screen(), response = deferred();
    page.open(); page.period(); page.respond = () => response.promise;
    const pending = page.start(), request = page.requests[0];
    if (change === 'unmount') page.close();
    else { page.viewer = { ...page.viewer, [change]: change === 'name' ? '새 직원' : 'ADMIN' }; page.render(); }
    assert.equal(request.signal.aborted, true);
    response.resolve({ ok: true, json: async () => ({ start: '2026-10-01', end: '2026-10-31', viewerName: '합성 직원', viewerRole: 'STAFF' }) });
    await pending;
    assert.equal(page.exports.length, 0);
    if (change !== 'unmount') { assert.equal(page.modal().props.open, false); page.close(); }
  }
});

test('a workbook generation guard becomes false after identity change or unmount', async () => {
  for (const change of ['name', 'role', 'unmount']) {
    const page = screen(), generated = deferred(), entered = deferred();
    page.open(); page.period();
    page.generate = async (_source, current) => { assert.equal(current(), true); entered.resolve(); await generated.promise; assert.equal(current(), false); };
    const pending = page.start();
    await entered.promise;
    if (change === 'unmount') page.close();
    else { page.viewer = { ...page.viewer, [change]: change === 'name' ? '새 직원' : 'ADMIN' }; page.render(); }
    generated.resolve(); await pending;
    if (change !== 'unmount') { assert.equal(page.modal().props.open, false); page.close(); }
  }
});
