const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'app/(admin)/page.tsx'), 'utf8');
const ast = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = name => ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name).getText(ast);
const clean = value => JSON.parse(JSON.stringify(value));

function compile(code, context = {}) {
  const javascript = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  return vm.runInNewContext(javascript, { require, exports: {}, ...context });
}

const modules = new Map();
function load(relative) {
  if (modules.has(relative)) return modules.get(relative);
  const module = { exports: {} };
  modules.set(relative, module.exports);
  compile(fs.readFileSync(path.join(root, relative), 'utf8'), {
    module, exports: module.exports,
    require: name => name.startsWith('.') ? load(path.posix.join(path.posix.dirname(relative), name) + '.ts') : require(name),
  });
  return module.exports;
}

const baseCash = [
  { id: 'own-in', customerId: 'mine', paidDate: '2026-10-03', amount: 700 },
  { id: 'own-out', customerId: 'mine', paidDate: '2026-10-20', amount: -50 },
  { id: 'foreign-in', customerId: 'other', paidDate: '2026-10-03', amount: 900 },
  { id: 'unlinked', paidDate: '2026-10-03', amount: 9999 },
];

function fixture() {
  const customer = (id, manager) => ({ id, manager, coordinationManager: '내 담당자', name: id, createdAt: '2026-10-01', contractDate: '2026-10-01', contractAmount: 2000, eformsignStatus: 'complete', isAccident: false });
  const customers = [customer('mine', ' 내 담당자 '), customer('other', '다른 담당자')];
  const payment = (customerId, id, patch = {}) => ({ id: `${customerId}-${id}`, customerId, dueDate: '2026-10-02', dueAmount: 100, paidAmount: 0, paidDate: '', status: '예정', ...patch });
  const repayment = (customerId, id, patch = {}) => ({ id: `${customerId}-${id}`, customerId, dueDate: '2026-10-02', amount: 100, paidAmount: 0, paidDate: '', status: '예정', lenderName: '합성 업체', memo: '', ...patch });
  const payments = customers.flatMap(customer => [
    payment(customer.id, 'plan', { dueAmount: 500 }),
    payment(customer.id, 'paid', { dueAmount: 300, paidAmount: 300, paidDate: '2026-10-03', status: '완료' }),
    payment(customer.id, 'empty', { dueAmount: 0 }),
    payment(customer.id, 'confirmation', { status: '완료' }),
  ]);
  const repayments = customers.flatMap(customer => [
    repayment(customer.id, 'plan'),
    repayment(customer.id, 'paid', { amount: 120, paidAmount: 120, paidDate: '2026-10-03', status: '상환완료' }),
    repayment(customer.id, 'closed', { amount: 80, status: '종결' }),
  ]);
  payments.push(payment('missing-customer', 'orphan', { dueAmount: 10000, paidAmount: 1000, paidDate: '2026-10-03' }));
  repayments.push(repayment('missing-customer', 'orphan', { amount: 10000 }));
  return { customers, payments, repayments, additionalContracts: [], recoveries: [], recoveryAllocations: [], recoveryRefunds: [],
    settlements: baseCash.map(row => ({...row})), updateRepayment: () => { throw new Error('No writes allowed'); },
  };
}

// Simulate the read-only RPC independently of the raw settlements visible to this
// account. Staff RLS may return no settlements while this aggregate remains valid.
function aggregateFixture(rows) {
  const days = new Map();
  for (const row of rows) {
    const day = days.get(row.paidDate) || {paidDate: row.paidDate, inflow: 0, outflow: 0, net: 0};
    day.inflow += Math.max(0, row.amount);
    day.outflow += Math.max(0, -row.amount);
    day.net += row.amount;
    days.set(row.paidDate, day);
  }
  return [...days.values()];
}

function dashboard(store, name, role = 'STAFF') {
  const assignedIds = new Set(store.customers.filter(customer => name.trim() && customer.manager.trim() === name.trim()).map(customer => customer.id));
  const serverStore = {...store,
    dashboardCashSummary: Object.hasOwn(store, 'dashboardCashSummary') ? store.dashboardCashSummary : {
      company: aggregateFixture(baseCash), assigned: aggregateFixture(baseCash.filter(row => assignedIds.has(row.customerId))),
    }, dashboardCashError: store.dashboardCashError ?? null,
  };
  function CalendarProbe() { return null; }
  const Component = compile(declaration('Dashboard') + ';Dashboard', {
    useAdminStore: () => serverStore, useRole: () => ({ name, role, isAdmin: role === 'ADMIN' }),
    useMemo: create => create(), useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    today: () => '2026-10-10', monthRange: () => ({ start: '2026-10-01', end: '2026-10-31' }),
    ...load('lib/schedule-ledger.ts'), ...load('lib/payment-metrics.ts'), ...load('lib/bank-cash-metrics.ts'),
    ...load('lib/revenue-metrics.ts'), ...load('lib/calendar-status.ts'), ...load('lib/supabase/refresh-queue.ts'),
    ...load('lib/dashboard-cash-summary.ts'),
    duplicateCustomerTag: () => '', inRange: (date, start, end) => date >= start && date <= end,
    isEformSignedStatus: value => value === 'complete', won: String, hasRepaymentProblem: () => false,
    setRepaymentProblemMemo: (memo, checked) => checked ? memo + '\n상환에 문제 있음' : memo,
    MonthCalendar: CalendarProbe, Card: props => React.createElement('section', props), PageHeader: () => null,
    DateRangePicker: () => null, Users: () => null, CircleDollarSign: () => null, WalletCards: () => null,
  });
  const tree = Component();
  const calendars = [], calendarKeys = [];
  let retry;
  function visit(node) {
    if (!React.isValidElement(node)) return;
    if (node.type === CalendarProbe) { calendars.push(node.props); calendarKeys.push(node.key); }
    if (node.type === 'button' && node.props.children === '다시 조회') retry = node.props.onClick;
    React.Children.forEach(node.props.children, visit);
  }
  visit(tree);
  return { calendars, calendarKeys, topCards: renderToStaticMarkup(tree), retry };
}

test('staff calendars and monthly/half-month totals use only the login sales manager', () => {
  const store = fixture();
  store.settlements = [];
  const before = JSON.stringify(store);
  const result = dashboard(store, '내 담당자', 'STAFF');
  assert.equal(result.calendars.length, 2);
  for (const calendar of result.calendars) {
    assert.ok(calendar.items.length > 0);
    assert.ok(calendar.items.every(item => item.customerId === 'mine'));
  }
  const payment = result.calendars[0], repayment = result.calendars[1];
  assert.ok(payment.items.some(item => item.id === 'schedule-mine-plan'));
  assert.ok(payment.items.some(item => item.id === 'paid-mine-paid'));
  assert.ok(payment.items.some(item => item.id === 'history-mine-paid'));
  assert.ok(payment.items.some(item => item.id === 'history-mine-empty'));
  assert.equal(payment.summary.paid, 650);
  assert.equal(payment.summary.inflow, 700);
  assert.equal(payment.summary.outflow, 50);
  assert.equal(payment.summary.expected, 600);
  assert.deepEqual(clean(payment.summary.periods.map(row => row.paid)), [700, -50]);
  assert.ok(repayment.items.some(item => item.id === 'mine-plan'));
  assert.ok(repayment.items.some(item => item.id === 'actual-repayment-mine-paid'));
  assert.ok(repayment.items.some(item => item.id === 'completion-mine-closed'));
  assert.equal(repayment.summary.paid, 120);
  assert.equal(repayment.summary.expected, 100);
  assert.equal(JSON.stringify(store), before);
});

test('administrators retain the original whole-firm calendars and cash totals even without assigned customers', () => {
  const store = fixture(), before = JSON.stringify(store);
  const staff = dashboard(store, '내 담당자');
  const administrator = dashboard(store, '전담 관리자', 'ADMIN');
  assert.equal(administrator.topCards, staff.topCards);
  for (const calendar of administrator.calendars) {
    assert.ok(calendar.items.some(item => item.customerId === 'mine'));
    assert.ok(calendar.items.some(item => item.customerId === 'other'));
  }
  const payment = administrator.calendars[0], repayment = administrator.calendars[1];
  assert.ok(payment.items.some(item => item.id === 'paid-missing-customer-orphan'));
  assert.ok(repayment.items.some(item => item.id === 'missing-customer-orphan'));
  assert.equal(payment.summary.paid, 11549);
  assert.equal(payment.summary.inflow, 11599);
  assert.equal(payment.summary.outflow, 50);
  assert.equal(payment.summary.expected, 1200);
  assert.equal(repayment.summary.paid, 240);
  assert.equal(repayment.summary.expected, 10200);
  const sameNameAdmin = dashboard(store, '내 담당자', 'ADMIN');
  assert.notDeepEqual(sameNameAdmin.calendarKeys, staff.calendarKeys, 'role changes clear open calendar previews');
  assert.equal(JSON.stringify(store), before);
});

test('changing identity changes only calendar scope and blank/unknown identities show no calendars for other managers', () => {
  const store = fixture();
  store.settlements = [];
  const mine = dashboard(store, '내 담당자');
  const other = dashboard(store, '다른 담당자');
  assert.equal(mine.topCards, other.topCards);
  assert.ok(other.calendars.every(calendar => calendar.items.every(item => item.customerId === 'other')));
  assert.equal(other.calendars[0].summary.paid, 900);
  for (const name of ['', '   ', '미등록 직원']) {
    const result = dashboard(store, name);
    assert.equal(result.topCards, mine.topCards);
    assert.ok(result.calendars.every(calendar => calendar.items.length === 0 && calendar.summary.total === 0));
  }
});

test('staff cash totals remain correct with an empty RLS-filtered ledger and company totals are identical across accounts', () => {
  const store = fixture();
  store.settlements = [];
  const before = JSON.stringify(store);
  const mine = dashboard(store, ' 내 담당자 ');
  const other = dashboard(store, '다른 담당자');
  assert.match(mine.topCards, />11599</);
  assert.match(mine.topCards, />50</);
  assert.match(mine.topCards, />11549</);
  assert.equal(mine.topCards, other.topCards);
  assert.equal(mine.calendars[0].summary.paid, 650);
  assert.deepEqual(clean(mine.calendars[0].summary.periods.map(period => [period.inflow, period.outflow, period.paid])), [[700, 0, 700], [0, 50, -50]]);
  assert.equal(other.calendars[0].summary.paid, 900);
  for (const name of ['', '  ', '미등록 직원']) {
    const unknown = dashboard(store, name);
    assert.equal(unknown.topCards, mine.topCards);
    assert.equal(unknown.calendars[0].summary.paid, 0);
    assert.ok(unknown.calendars.every(calendar => calendar.items.length === 0));
  }
  assert.equal(JSON.stringify(store), before);
});

test('staff aggregate errors show an unavailable amount while administrator raw-ledger totals remain intact', () => {
  const store = fixture();
  let refreshed = 0;
  store.refresh = async () => {refreshed += 1;};
  store.dashboardCashSummary = null;
  store.dashboardCashError = '입출금 집계 요청 실패';
  const staff = dashboard(store, '내 담당자');
  assert.match(staff.topCards, /—/);
  assert.match(staff.topCards, /role="alert"/);
  assert.match(staff.topCards, /입출금 합계를 불러오지 못했습니다/);
  assert.doesNotMatch(staff.topCards, />11599</);
  assert.equal(staff.calendars[0].summary.cashUnavailable, true);
  assert.equal(staff.calendars[0].summary.expected, 600, 'schedule forecasts remain available during a cash outage');
  const paymentCalendar = calendarScreen({items: [], summary: staff.calendars[0].summary}).html();
  assert.equal((paymentCalendar.match(/>—</g) || []).length, 10, 'month and both half-month cash/combined amounts are unavailable');
  assert.match(paymentCalendar, />600</);
  assert.equal(typeof staff.retry, 'function');
  staff.retry();
  assert.equal(refreshed, 1);
  const admin = dashboard(store, '전담 관리자', 'ADMIN');
  assert.match(admin.topCards, />11599</);
  assert.match(admin.topCards, />50</);
  assert.match(admin.topCards, />11549</);
  assert.equal(admin.calendars[0].summary.paid, 11549);
  assert.doesNotMatch(admin.topCards, /입출금 합계를 불러오지 못했습니다/);
});

test('a successful empty cash aggregate displays valid zero amounts without an outage alert', () => {
  const store = fixture();
  store.settlements = [];
  store.dashboardCashSummary = {company: [], assigned: []};
  store.dashboardCashError = null;
  const staff = dashboard(store, '내 담당자');
  assert.doesNotMatch(staff.topCards, /—|role="alert"|다시 조회/);
  assert.equal(staff.calendars[0].summary.paid, 0);
  assert.equal(staff.calendars[0].summary.cashUnavailable, false);
  const calendar = calendarScreen({items: [], summary: staff.calendars[0].summary}).html();
  assert.doesNotMatch(calendar, /—/);
  assert.match(calendar, />0</);
});

test('a stale repayment action cannot update a different manager customer', () => {
  const store = fixture(), writes = [];
  store.updateRepayment = async (id, patch) => { writes.push({ id, patch }); };
  const repayment = dashboard(store, '내 담당자').calendars[1];
  repayment.onProblemChange('other-plan', true);
  assert.deepEqual(writes, []);
  repayment.onProblemChange('mine-plan', true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].id, 'mine-plan');
});

function calendarScreen(initialProps = {}) {
  const states = [];
  let hook = 0;
  const Component = compile(declaration('MonthCalendar') + ';MonthCalendar', {
    useState: initial => {
      const index = hook++;
      if (!(index in states)) states[index] = initial;
      return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    ...load('lib/calendar-status.ts'),
    sortPaymentDayItems: compile(declaration('sortPaymentDayItems') + ';sortPaymentDayItems'),
    isLatePaymentItem: row => !row.done && ['연체', '미납'].includes(row.status),
    Card: props => React.createElement('section', props), CalendarDays: () => null,
    Link: ({ prefetch, ...props }) => React.createElement('a', props),
    today: () => '2026-10-01', shiftMonth: () => '2026-10', won: String,
    window: { innerWidth: 1600, innerHeight: 1000 },
  });
  const props = { title: '캘린더', month: '2026-10', onMonthChange: () => {}, tone: 'blue',
    items: [{ id: 'one', customerId: '고객 & 1', label: '동명이인', date: '2026-10-01', sub: '예정 100', amount: 100, done: false, status: '예정' }], ...initialProps };
  const render = () => { hook = 0; return Component(props); };
  function find(tree, predicate) {
    if (!React.isValidElement(tree)) return;
    if (predicate(tree)) return tree;
    let found;
    React.Children.forEach(tree.props.children, child => { found ||= find(child, predicate); });
    return found;
  }
  const event = { currentTarget: { getBoundingClientRect: () => ({ right: 100, left: 0, top: 100 }), closest() { return this; } }, stopPropagation() {} };
  return { props, render, find, event, html: () => renderToStaticMarkup(render()) };
}

test('pinned calendar names link to the exact customer and removed scope rows disappear from an already open preview', () => {
  const { props, render, find, event } = calendarScreen();
  const day = find(render(), node => !!node.props.onMouseEnter && renderToStaticMarkup(node).includes('동명이인'));
  day.props.onMouseEnter(event);
  assert.doesNotMatch(renderToStaticMarkup(render()), /href=/);
  const pin = find(render(), node => node.props['aria-label'] === '2026-10-01 일정 고정');
  assert.ok(pin);
  pin.props.onClick(event);
  const pinned = renderToStaticMarkup(render());
  assert.match(pinned, /고정됨/);
  assert.match(pinned, new RegExp(`href="/customers\\?customer=${encodeURIComponent('고객 & 1')}"`));
  assert.match(pinned, /동명이인 고객정보 열기/);
  props.items = [];
  const removed = renderToStaticMarkup(render());
  assert.doesNotMatch(removed, /동명이인|href=|z-\[90\]/);
});

test('open hover and pinned previews immediately use current names, amounts, customer links and newly added same-day rows', () => {
  for (const interaction of ['onMouseEnter', 'onClick']) {
    const page = calendarScreen();
    page.find(page.render(), node => !!node.props.onMouseEnter && renderToStaticMarkup(node).includes('동명이인')).props[interaction](page.event);
    page.props.items = [
      { ...page.props.items[0], customerId: '새 고객 ID', label: '갱신된 이름', sub: '변경된 금액 400', amount: 400 },
      { ...page.props.items[0], id: 'new-same-day', label: '같은 날 새 일정', amount: 50 },
    ];
    const html = page.html(), popup = html.slice(html.lastIndexOf('max-h-[174px]'));
    assert.match(popup, /갱신된 이름|변경된 금액 400/);
    assert.match(popup, /같은 날 새 일정/);
    assert.doesNotMatch(popup, /동명이인/);
    assert.match(html, /분납 총합 450/);
    if (interaction === 'onClick') assert.match(popup, new RegExp(`customer=${encodeURIComponent('새 고객 ID')}`));
  }
});

test('a moved/deleted pinned day or month change removes its backdrop and permits hovering the new current day', () => {
  const page = calendarScreen();
  page.find(page.render(), node => node.props['aria-label'] === '2026-10-01 일정 고정').props.onClick(page.event);
  page.props.items = [{ ...page.props.items[0], date: '2026-10-02', label: '이동된 일정' }];
  let html = page.html();
  assert.doesNotMatch(html, /고정됨|z-\[90\]|max-h-\[174px\]/);
  page.find(page.render(), node => !!node.props.onMouseEnter && renderToStaticMarkup(node).includes('이동된 일정')).props.onMouseEnter(page.event);
  assert.match(page.html(), /10월 2일 일정/);
  assert.doesNotMatch(page.html(), /고정됨|z-\[90\]/);
  page.find(page.render(), node => node.props['aria-label'] === '2026-10-02 일정 고정').props.onClick(page.event);
  page.props.month = '2026-11';
  assert.doesNotMatch(page.html(), /고정됨|z-\[90\]|10월 2일 일정/);
  page.props.items = [{ ...page.props.items[0], date: '2026-11-04' }];
  page.find(page.render(), node => !!node.props.onMouseEnter && renderToStaticMarkup(node).includes('이동된 일정')).props.onMouseEnter(page.event);
  assert.match(page.html(), /11월 4일 일정/);
  assert.doesNotMatch(page.html(), /고정됨|z-\[90\]/);
});

test('repayment checkbox changes stay immediate until new props arrive and then follow the latest server value', () => {
  const page = calendarScreen({ tone: 'amber' });
  page.find(page.render(), node => node.props['aria-label'] === '2026-10-01 일정 고정').props.onClick(page.event);
  const checkbox = () => page.find(page.render(), node => node.props['aria-label'] === '상환 문제 표시');
  assert.equal(checkbox().props.checked, false);
  checkbox().props.onChange({ target: { checked: true } });
  assert.equal(checkbox().props.checked, true);
  page.props.items = [{ ...page.props.items[0], problem: true, label: '서버 확인 이름' }];
  assert.equal(checkbox().props.checked, true);
  page.props.items = [{ ...page.props.items[0], problem: false }];
  assert.equal(checkbox().props.checked, false);
  assert.match(page.html(), /서버 확인 이름/);
});
