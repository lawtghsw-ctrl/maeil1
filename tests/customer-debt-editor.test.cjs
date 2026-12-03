const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const jsx = require('react/jsx-runtime');
const {webcrypto} = require('node:crypto');

const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const customer = {id: 'customer-a', name: '가상 고객 가', phone: '010-0000-0000'};
const debt = (patch = {}) => ({id: 'debt-a', kind1: '신용', kind2: '신용대출', lender: '가상 은행', executedAt: '2026-12-03', balance: 1200000, source: 'manual', ...patch});

function compile(source, context = {}) {
  const module = {exports: {}};
  const code = ts.transpileModule(source, {compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  }}).outputText;
  vm.runInNewContext(code, {module, exports: module.exports, Error, console, crypto: webcrypto, ...context});
  return module.exports;
}

function declaration(file, name) {
  const source = fs.readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const node = ast.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
  assert.ok(node, `${file} ${name}`);
  return node.getText(ast);
}

const duplicateApi = compile(declaration('lib/debt-parsers/index.ts', 'findLikelyDuplicate') + ';exports.findLikelyDuplicate=findLikelyDuplicate;');
const debtApi = compile(fs.readFileSync('lib/customer-debts.ts', 'utf8'), {
  require(name) {
    if (name === '@/lib/debt-parsers') return duplicateApi;
    throw Error(name);
  },
});

function hooks() {
  const state = [], dependencies = [], cleanups = [], pending = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
      return [state[index], value => {state[index] = typeof value === 'function' ? value(state[index]) : value;}];
    },
    useRef(initial) {const index = cursor++; return state[index] ??= {current: initial};},
    useMemo(fn) {return fn();},
    useEffect(effect, deps) {
      const index = cursor++, previous = dependencies[index];
      if (!previous || deps.some((value, i) => value !== previous[i])) {
        dependencies[index] = deps;
        pending.push(() => {cleanups[index]?.(); cleanups[index] = effect();});
      }
    },
  };
  return {react, begin() {cursor = 0;}, effects() {pending.splice(0).forEach(effect => effect());}};
}

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object') return [];
  return [node, ...elements(node.props?.children)];
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node && typeof node === 'object') return text(node.props?.children);
  return node == null || typeof node === 'boolean' ? '' : String(node);
}
function deferred() {
  let resolve;
  const promise = new Promise(done => {resolve = done;});
  return {promise, resolve};
}

function editor() {
  const runtime = hooks(), reads = [], writes = [], dirty = [], busy = [];
  let parsed = {ok: true, items: []}, tree;
  const supabase = {
    from(table) {
      assert.equal(table, 'customer_debt_sheets');
      const request = {table, ...deferred()};
      const query = {
        select(columns) {request.columns = columns; return query;},
        eq(column, value) {request.column = column; request.customerId = value; return query;},
        maybeSingle() {reads.push(request); return request.promise;},
      };
      return query;
    },
    rpc(name, args) {
      const request = {name, args: plain(args), ...deferred()};
      writes.push(request);
      return request.promise;
    },
  };
  const screen = compile(fs.readFileSync('components/customer-debt-status.tsx', 'utf8'), {
    window: {confirm: () => true},
    require(name) {
      if (name === 'react') return runtime.react;
      if (name === 'react/jsx-runtime') return jsx;
      if (name === 'lucide-react') return {Paperclip: 'Paperclip', Plus: 'Plus', Save: 'Save', Trash2: 'Trash2'};
      if (name === '@/components/ui') return {Button: 'Button', Card: 'Card'};
      if (name === '@/lib/supabase/client') return {createClient: () => supabase};
      if (name === '@/lib/customer-debts') return debtApi;
      if (name === '@/lib/debt-parsers') return {parseDebtFile: async () => await parsed};
      if (name === '@/lib/debt-parsers/types') return {LOAN_KIND1_OPTIONS: ['신용', '담보', '개인', '보증', '기타']};
      if (name === '@/lib/utils') return {won: value => `${value.toLocaleString('ko-KR')}원`};
      throw Error(name);
    },
  });
  const props = {customer, onDirtyChange: value => dirty.push(value), onBusyChange: value => busy.push(value)};
  const page = {
    props, reads, writes, dirty, busy,
    render() {runtime.begin(); tree = screen.CustomerDebtStatus(props); runtime.effects(); return tree;},
    async settle() {await tick(); page.render(); page.render(); return tree;},
    get tree() {return tree;},
    button(label) {
      const found = elements(tree).find(node => ['Button', 'button'].includes(node.type) && text(node) === label);
      assert.ok(found, `button ${label}`); return found;
    },
    input(label) {
      const found = elements(tree).find(node => node.props['aria-label'] === label);
      assert.ok(found, `input ${label}`); return found;
    },
    edit(label, value) {page.input(label).props.onChange({target: {value}}); page.render();},
    add() {page.button('추가').props.onClick(); page.render();},
    upload(result, filename = '가상 채무.html') {
      parsed = result;
      page.input('채무정보 파일').props.onChange({target: {files: [{name: filename, size: 100}], value: filename}});
      page.render();
    },
    async ready(rows = [], version = 0) {
      page.render(); reads.at(-1).resolve({data: {rows: plain(rows), version}, error: null}); await page.settle(); return page;
    },
  };
  return page;
}

test('debt reads select only the chosen customer and ignore an older customer response', async () => {
  const page = editor(); page.render();
  assert.deepEqual({columns: page.reads[0].columns, column: page.reads[0].column, id: page.reads[0].customerId}, {columns: 'rows,version', column: 'customer_id', id: 'customer-a'});
  page.props.customer = {...customer, id: 'customer-b', name: '가상 고객 나'}; page.render();
  page.reads[0].resolve({data: {rows: [debt()], version: 9}, error: null}); await page.settle();
  assert.match(text(page.tree), /불러오는 중/);
  page.reads[1].resolve({data: {rows: [debt({id: 'b', lender: '두 번째 은행'})], version: 2}, error: null}); await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, '두 번째 은행');
  assert.equal(page.writes.length, 0);
});

test('manual edits convert thousand-won inputs and save only the selected debt sheet', async () => {
  const page = await editor().ready([], 4); page.add();
  page.edit('1번째 채무 금융사', '수기 은행'); page.edit('1번째 채무 구분2', '새 상품');
  page.edit('1번째 채무 실행일', '2026-12-01'); page.edit('1번째 채무 잔액(천원)', '1,234.567');
  assert.equal(page.dirty.at(-1), true); assert.match(text(page.tree), /1,234,567원/);
  const save = page.button('채무현황 저장').props.onClick();
  assert.equal(page.writes.length, 1);
  const request = page.writes[0]; assert.equal(request.name, 'save_customer_debts');
  assert.equal(request.args.p_customer_id, 'customer-a'); assert.equal(request.args.p_expected_version, 4);
  assert.equal(request.args.p_rows[0].balance, 1234567); assert.equal(request.args.p_rows[0].lender, '수기 은행');
  assert.deepEqual(Object.keys(request.args).sort(), ['p_customer_id', 'p_expected_version', 'p_rows']);
  request.resolve({data: {rows: request.args.p_rows, version: 5}, error: null}); await save; await page.settle();
  assert.equal(page.dirty.at(-1), false); assert.equal(page.button('채무현황 저장').props.disabled, true);
  assert.equal(page.input('1번째 채무 잔액(천원)').props.value, '1,234.567');
});

test('a pending save blocks duplicate requests, and a failed save retains the whole draft', async () => {
  const page = await editor().ready([debt()], 2); page.edit('1번째 채무 금융사', '저장 전 수정 은행');
  const click = page.button('채무현황 저장').props.onClick, first = click(), repeated = click(); page.render();
  assert.equal(page.writes.length, 1); assert.equal(page.busy.at(-1), true);
  assert.equal(elements(page.tree).find(node => node.type === 'fieldset').props.disabled, true);
  page.writes[0].resolve({data: null, error: {message: '가상 네트워크 실패'}}); await Promise.all([first, repeated]); await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, '저장 전 수정 은행');
  assert.equal(page.dirty.at(-1), true); assert.equal(page.busy.at(-1), false); assert.match(text(page.tree), /가상 네트워크 실패/);
  const retry = page.button('채무현황 저장').props.onClick();
  assert.equal(page.writes[1].args.p_expected_version, 2);
  page.writes[1].resolve({data: {rows: page.writes[1].args.p_rows, version: 3}, error: null}); await retry;
});

test('same-customer store refresh does not replace a dirty local draft or re-read its baseline', async () => {
  const page = await editor().ready([debt()], 1); page.edit('1번째 채무 금융사', '작성 중 은행');
  page.props.customer = {...customer, name: '스토어에서 새로 온 고객 이름'}; page.render(); await page.settle();
  assert.equal(page.reads.length, 1); assert.equal(page.input('1번째 채무 금융사').props.value, '작성 중 은행');
  assert.equal(page.dirty.at(-1), true); assert.equal(page.writes.length, 0);
});

test('imports preserve manual rows, skip likely duplicates, and append only new file rows', async () => {
  const original = debt({note: '보존할 수기 메모', originalAmount: 1700000});
  const page = await editor().ready([original], 7);
  page.upload({ok: true, items: [debt({id: 'parsed-duplicate', balance: 1200100, note: '덮어쓰면 안 되는 파일 메모'}), debt({id: 'parsed-new', lender: '신규 금융사', balance: 450000}), debt({id: 'parsed-new-again', lender: '신규 금융사', balance: 450000})]});
  await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, original.lender);
  assert.equal(page.input('2번째 채무 금융사').props.value, '신규 금융사');
  assert.match(text(page.tree), /1건을 추가/); assert.match(text(page.tree), /중복 의심 2건/);
  const pending = page.button('채무현황 저장').props.onClick();
  const payload = page.writes[0].args.p_rows;
  assert.deepEqual(payload[0], original); assert.equal(payload[1].source, 'file'); assert.equal(payload[1].sourceFileName, '가상 채무.html');
  assert.notEqual(payload[1].id, 'parsed-new');
  page.writes[0].resolve({data: {rows: payload, version: 8}, error: null}); await pending;
});

test('an in-flight file import blocks saves and repeated imports until parsing finishes', async () => {
  const page = await editor().ready([debt()], 1), imported = deferred();
  page.upload(imported.promise); assert.equal(page.busy.at(-1), true);
  assert.equal(elements(page.tree).find(node => node.type === 'fieldset').props.disabled, true);
  await page.button('채무현황 저장').props.onClick();
  page.upload({ok: true, items: [debt({lender: '재진입하면 안 되는 은행'})]});
  assert.equal(page.writes.length, 0);
  imported.resolve({ok: true, items: [debt({lender: '첫 번째 파일 은행'})]}); await page.settle();
  assert.equal(page.busy.at(-1), false); assert.equal(page.input('2번째 채무 금융사').props.value, '첫 번째 파일 은행');
  assert.doesNotMatch(text(page.tree), /재진입하면 안 되는 은행/);
});

test('invalid numeric drafts and unsuccessful imports preserve existing data without writing', async () => {
  const page = await editor().ready([debt()], 0);
  for (const value of ['-1', '1.2345', 'abc', '9007199254740992']) {
    page.edit('1번째 채무 잔액(천원)', value);
    assert.equal(page.button('채무현황 저장').props.disabled, true);
    await page.button('채무현황 저장').props.onClick(); assert.equal(page.writes.length, 0);
  }
  page.edit('1번째 채무 잔액(천원)', '1,200');
  assert.equal(page.dirty.at(-1), false);
  page.upload({ok: false, items: [], message: '지원되지 않는 가상 파일'}, '예시.pdf'); await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, '가상 은행');
  assert.equal(page.dirty.at(-1), false); assert.match(text(page.tree), /지원되지 않는 가상 파일/);
});

test('version conflicts retain the draft and reload only after an explicit confirmed action', async () => {
  const page = await editor().ready([debt()], 3); page.edit('1번째 채무 금융사', '충돌한 초안');
  const save = page.button('채무현황 저장').props.onClick();
  page.writes[0].resolve({data: null, error: {code: '40001', message: '다른 편집자가 먼저 저장했습니다.'}}); await save; await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, '충돌한 초안'); assert.equal(page.reads.length, 1);
  page.button('저장된 내용 다시 불러오기').props.onClick(); page.render();
  assert.equal(page.reads.length, 2);
  page.reads[1].resolve({data: {rows: [debt({lender: '저장된 최신 은행'})], version: 4}, error: null}); await page.settle();
  assert.equal(page.input('1번째 채무 금융사').props.value, '저장된 최신 은행'); assert.equal(page.dirty.at(-1), false);
});

function workspace() {
  const runtime = hooks(), confirms = [];
  let confirmResult = false, tree;
  const seed = {...customer, manager: '가상 담당', coordinationManager: '가상 조율', contractAmount: 0, prepaidAmount: 0};
  const store = {customers: [seed], payments: [], recoveries: [], additionalContracts: [], repayments: []};
  const context = {useAdminStore: () => store, useSearchParams: () => new URLSearchParams(), ...runtime.react, window: {confirm(message) {confirms.push(message); return confirmResult;}},
    emptyCustomer: () => ({}), staffManager: value => value, newestFirst: () => 0, pageRows: rows => rows, won: String,
    customerOutstanding: () => 0, customerPaid: () => 0, customerCredit: () => 0, customerCumulativePaid: () => 0,
    eformStatus: () => ({tone: 'gray', label: '미발송'}), require: name => name === 'react/jsx-runtime' ? jsx : require(name),
  };
  for (const name of ['PageHeader', 'Button', 'Card', 'SearchBox', 'Badge', 'Pagination', 'Modal', 'InlineModalContent', 'CustomerFormFields', 'CustomerDebtStatus', 'CustomerModal', 'CustomerDetail', 'PaymentScheduleModal', 'RepaymentScheduleModal', 'AdditionalContractsModal', 'RecoveriesModal', 'ScheduleNoticeModal', 'EformsignModal', 'SalesCalculator', 'ConfirmDelete', 'Calculator', 'RefreshCw', 'Plus', 'Trash2']) context[name] = name;
  const screen = compile(declaration('app/(admin)/[section]/page.tsx', 'Customers') + ';exports.Customers=Customers;', context);
  const page = {confirms, setConfirm(value) {confirmResult = value;}, render() {runtime.begin(); tree = screen.Customers(); runtime.effects(); return tree;},
    get tree() {return tree;}, component(name) {return elements(tree).find(node => node.type === name);},
    tab(label) {return elements(page.component('Modal')).find(node => node.type === 'Button' && text(node) === label);},
  };
  page.render();
  elements(tree).find(node => node.type === 'Button' && text(node) === '고객정보').props.onClick({stopPropagation() {}});
  page.render(); page.tab('채무현황').props.onClick(); page.render();
  return page;
}

test('customer workspace blocks tab changes and closing while a debt save or import is pending', () => {
  const page = workspace(), editor = page.component('CustomerDebtStatus'); assert.ok(editor);
  editor.props.onDirtyChange(true); editor.props.onBusyChange(true);
  page.tab('고객정보').props.onClick(); page.component('Modal').props.onClose(); page.render();
  assert.ok(page.component('CustomerDebtStatus')); assert.equal(page.component('Modal').props.open, true); assert.equal(page.confirms.length, 0);
  editor.props.onBusyChange(false); page.tab('고객정보').props.onClick(); page.render();
  assert.ok(page.component('CustomerDebtStatus')); assert.equal(page.confirms.length, 1);
  page.setConfirm(true); page.tab('고객정보').props.onClick(); page.render();
  assert.equal(page.component('CustomerDebtStatus'), undefined); assert.ok(page.component('CustomerFormFields'));
});

test('a successful debt save clears the parent dirty guard so navigation needs no confirmation', () => {
  const page = workspace(), editor = page.component('CustomerDebtStatus');
  editor.props.onDirtyChange(true); editor.props.onDirtyChange(false);
  page.tab('고객정보').props.onClick(); page.render();
  assert.equal(page.confirms.length, 0); assert.equal(page.component('CustomerDebtStatus'), undefined);
});

test('debt input capture delegates dirty state to the editor instead of marking unchanged input dirty', () => {
  const page = workspace();
  const wrapper = elements(page.tree).find(node => node.type === 'div' && node.props.onInputCapture);
  assert.ok(wrapper); wrapper.props.onInputCapture(); wrapper.props.onChangeCapture();
  page.tab('고객정보').props.onClick(); page.render();
  assert.equal(page.confirms.length, 0); assert.equal(page.component('CustomerDebtStatus'), undefined);
});
