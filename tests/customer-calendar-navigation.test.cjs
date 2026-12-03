const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync('app/(admin)/[section]/page.tsx', 'utf8');
const ast = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const owner = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'Customers');
assert.ok(owner);
const compiled = ts.transpileModule(owner.getText(ast) + ';Customers', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children)];
}

function screen(requested = 'customer-a') {
  const hooks = [], effects = [], writes = [];
  let cursor = 0, dirty = true, tree;
  const page = { requested, writes,
    store: { customers: [], payments: [], additionalContracts: [], recoveries: [], repayments: [],
      addCustomer: (...args) => { writes.push(['add', ...args]); },
      updateCustomer: (...args) => { writes.push(['update', ...args]); },
      deleteCustomer: (...args) => { writes.push(['delete', ...args]); },
    },
  };
  const context = {
    require, exports: {}, window: { confirm: () => true },
    fetch() { throw new Error('Customer navigation must never send requests'); },
    useSearchParams: () => new URLSearchParams(page.requested === null ? '' : 'customer=' + encodeURIComponent(page.requested)),
    useAdminStore: () => page.store,
    useState(initial) {
      const index = cursor++;
      if (!hooks[index]) hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [hooks[index].value, value => { hooks[index].value = typeof value === 'function' ? value(hooks[index].value) : value; dirty = true; }];
    },
    useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial }; },
    useMemo: create => create(),
    useEffect(effect, dependencies) {
      const index = cursor++, previous = hooks[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        hooks[index] = { dependencies };
        effects.push(effect);
      }
    },
    emptyCustomer: () => ({}), newestFirst: (left, right) => right.id.localeCompare(left.id), staffManager: name => name,
    pageRows: (rows, page, size) => rows.slice((page - 1) * size, page * size), won: String,
    customerOutstanding: () => 0, customerPaid: () => 0, customerCredit: () => 0, customerCumulativePaid: () => 0,
    eformStatus: () => ({ label: '확인', tone: 'gray' }),
  };
  function defineComponents(node) {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && /^[A-Z]/.test(node.tagName.getText(ast))) {
      context[node.tagName.getText(ast)] = node.tagName.getText(ast);
    }
    ts.forEachChild(node, defineComponents);
  }
  defineComponents(owner);
  const Component = vm.runInNewContext(compiled, context);
  page.render = () => {
    let rounds = 0;
    do {
      dirty = false; cursor = 0; tree = Component(); effects.splice(0).forEach(effect => effect());
      assert.ok(rounds++ < 15, 'customer query render should settle');
    } while (dirty);
    return tree;
  };
  page.workspace = () => nodes(page.render()).find(node => node.type === 'Modal' && node.props.title?.includes('고객 통합 관리'));
  page.editor = () => nodes(page.render()).find(node => node.type === 'CustomerFormFields');
  return page;
}

function customer(id, name = '동명이인') {
  return { id, name, phone: '01000000000', manager: '내 직원', coordinationManager: '조율 직원',
    contractAmount: 500000, baseContractAmount: 400000, prepaidAmount: 100000, basePrepaidAmount: 50000,
    lenderCount: 3, baseLenderCount: 2, createdAt: '2026-10-01', memo: '서버 원본' };
}

test('customer query waits for asynchronous store loading and opens exactly the requested customer information workspace', () => {
  const page = screen('customer-b');
  assert.equal(page.workspace(), undefined);
  const original = [customer('customer-a'), customer('customer-b')];
  page.store.customers = original;
  assert.equal(page.workspace().props.open, true);
  assert.equal(page.editor().props.form.id, 'customer-b');
  assert.equal(page.editor().props.form.contractAmount, 400000);
  assert.equal(page.editor().props.form.prepaidAmount, 50000);
  assert.equal(page.editor().props.form.lenderCount, 2);
  assert.deepEqual(page.writes, []);
  assert.deepEqual(page.store.customers, original);
  page.workspace().props.onClose();
  assert.equal(page.workspace().props.open, false);
  page.store.customers = original.map(row => ({ ...row }));
  assert.equal(page.workspace().props.open, false, 'ordinary realtime refresh must not reopen a dismissed deep link');
  assert.deepEqual(page.writes, []);
});

test('realtime source changes preserve an open local edit while a new customer query opens that exact new customer', () => {
  const page = screen('customer-a');
  page.store.customers = [customer('customer-a'), customer('customer-b')];
  assert.equal(page.editor().props.form.id, 'customer-a');
  page.editor().props.setForm({ ...page.editor().props.form, memo: '저장 전 로컬 편집' });
  page.store.customers = page.store.customers.map(row => ({ ...row, memo: '다른 직원의 최신 서버본' }));
  assert.equal(page.editor().props.form.memo, '저장 전 로컬 편집');
  page.requested = 'customer-b';
  assert.equal(page.workspace().props.open, true);
  assert.equal(page.editor().props.form.id, 'customer-b');
  assert.equal(page.editor().props.form.memo, '다른 직원의 최신 서버본');
  assert.deepEqual(page.writes, []);
});

test('missing customer IDs never select another customer and become available only after that exact record loads', () => {
  const page = screen('없는 ID & +');
  const original = [customer('customer-a'), customer('customer-b')];
  page.store.customers = original;
  assert.equal(page.workspace(), undefined);
  assert.equal(page.editor(), undefined);
  assert.deepEqual(page.writes, []);
  assert.deepEqual(page.store.customers, original);
  page.store.customers = [...original, customer('없는 ID & +', '나중에 도착한 고객')];
  assert.equal(page.workspace().props.open, true);
  assert.equal(page.editor().props.form.id, '없는 ID & +');
  assert.match(page.workspace().props.title, /나중에 도착한 고객/);
  page.workspace().props.onClose();
  page.requested = null; page.render();
  page.requested = '없는 ID & +';
  assert.equal(page.workspace().props.open, true, 'a new navigation after clearing the query may reopen the same customer');
  assert.deepEqual(page.writes, []);
});
