const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), ts = require('typescript');
const moduleValue = { exports: {} };
const code = ts.transpileModule(fs.readFileSync('lib/contract-ledger.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
new Function('module', 'exports', code)(moduleValue, moduleValue.exports);
const { buildContractLedgerReport, ledgerDate } = moduleValue.exports;

function fixture() {
  const source = { firmName: '합성 사채 로펌', start: '2026-11-01', end: '2026-12-03', manager: true,
    staffNames: ['직원1', '직원2'], customers: [], payments: [], additionalContracts: [], recoveries: [], recoveryAllocations: [], recoverySplits: [] };
  const customer = (id, patch = {}) => source.customers.push({ id, name: `합성 고객 ${id}`, manager: '직원1', contractDate: '2026-11-10', contractAmount: 3000000, ...patch });
  const pay = (id, customerId, patch = {}) => source.payments.push({ id, customerId, status: '완료', paidDate: '2026-11-10', paidAmount: 100000, paymentMethod: '계좌이체', scheduleType: '일반', ...patch });
  const recovery = (id, customerId, patch = {}) => source.recoveries.push({ id, customerId, recoveryDate: '2026-11-20', amount: 1000000,
    accountingVersion: 2, successFeeAmount: 300000, installmentAmount: 200000, ...patch });
  return { source, customer, pay, recovery };
}

test('ledger notes contain specific data issues without copying or changing customer memos',()=>{
 const {source,customer,pay}=fixture();customer('a',{memo:'개인 상담 메모 비공개'});pay('normal','a');
 let before=JSON.stringify(source),row=buildContractLedgerReport(source).sheets[0].rows[0];
 assert.equal(row.memo,'');assert.equal(row.balance,2900000);assert.equal(JSON.stringify(source),before);
 pay('other','a',{paidDate:'2026-12-02',paidAmount:1600000,paymentMethod:'기타'});
 before=JSON.stringify(source);row=buildContractLedgerReport(source).sheets[0].rows[0];
 assert.match(row.memo,/결제방식 확인 필요/);assert.match(row.memo,/‘기타’/);assert.match(row.memo,/2026-12-02/);assert.match(row.memo,/1,600,000원/);assert.match(row.memo,/분류 불가/);
 assert.doesNotMatch(row.memo,/개인 상담 메모 비공개/);assert.equal(row.balance,1300000);assert.equal(JSON.stringify(source),before);
 pay('undated-unknown','a',{paidDate:'',paidAmount:null});
 row=buildContractLedgerReport(source).sheets[0].rows[0];
 assert.match(row.memo,/입금일 미입력 내역 확인 필요/);assert.match(row.memo,/완료 실입금액 확인 필요/);
 assert.match(row.memo,/미수금·미수 경과일 확인 필요/);assert.equal(row.balance,null);
});

test('missing age baselines are explained while a valid accident override does not flag an unused base amount',()=>{
 const {source,customer,pay}=fixture();customer('a',{contractDate:''});pay('zero','a',{paidAmount:0});
 let row=buildContractLedgerReport(source).sheets[0].rows[0];
 assert.equal(row.balance,3000000);assert.equal(row.overdueDays,null);assert.match(row.memo,/마지막 납부일과 계약일이 모두 없어/);
 source.customers[0]={...source.customers[0],contractAmount:null,isAccident:true,accidentContractAmount:1000000,accidentMarkedAt:'2026-11-01'};
 source.payments[0].paidAmount=100000;
 row=buildContractLedgerReport(source).sheets[0].rows[0];
 assert.equal(row.balance,900000);assert.doesNotMatch(row.memo,/기본 계약금액 미입력/);
});

test('completed ordinary cash gives one customer row, the confirmed fee balance and days since the last actual payment', () => {
  const { source, customer, pay } = fixture(); customer('a'); pay('paid-a', 'a');
  pay('duplicate', 'a', { id: 'paid-a', paidAmount: 999999 });
  pay('future', 'a', { paidDate: '2026-12-04', paidAmount: 900000 });
  for (const [index, status] of ['예정', '연체', '미납', '환불', '선납부', '완료 '].entries()) pay(`excluded-${index}`, 'a', { status, paidAmount: 500000 });
  pay('shadow', 'a', { scheduleType: '환수', paidAmount: 1000000 });
  pay('linked-shadow', 'a', { sourceRecoveryId: 'r', paidAmount: 1000000 });
  const original = JSON.stringify(source), report = buildContractLedgerReport(source), row = report.sheets[0].rows[0];
  assert.equal(report.sheets[0].rows.length, 1); assert.equal(row.clientName, '합성 고객 a'); assert.equal(row.caseType, '사채');
  assert.equal(row.contractAmount, 3000000); assert.deepEqual(row.payments, [100000, 0, 0, 0]);
  assert.equal(row.balance, 2900000); assert.equal(row.priorPaid, 0); assert.equal(row.receiptCount, 1);
  assert.equal(row.lastPaymentDate, '2026-11-10'); assert.equal(row.overdueDays, 23); assert.equal(row.paymentStatus, '미수');
  assert.equal(JSON.stringify(source), original);
  pay('second', 'a', { paidDate: '2026-12-01', paidAmount: 50000, paymentMethod: '카드' });
  const combined = buildContractLedgerReport(source).sheets[0].rows;
  assert.equal(combined.length, 1); assert.deepEqual(combined[0].payments, [100000, 50000, 0, 0]);
  assert.equal(combined[0].contractAmount, 3000000); assert.equal(combined[0].balance, 2850000); assert.equal(combined[0].receiptCount, 2);
  assert.equal(combined[0].lastPaymentDate, '2026-12-01'); assert.equal(combined[0].overdueDays, 2);
});

test('the fee total includes cutoff additional contracts once and earlier cash reduces the as-of balance', () => {
  const { source, customer, pay } = fixture();
  customer('a', { contractAmount: 9999999, baseContractAmount: 3000000 });
  pay('period', 'a'); pay('before', 'a', { paidDate: '2026-10-20', paidAmount: 200000 });
  source.additionalContracts = [
    { id: 'extra', customerId: 'a', contractDate: '2026-11-20', contractAmount: 500000 },
    { id: 'extra', customerId: 'a', contractDate: '2026-11-20', contractAmount: 9000000 },
    { id: 'future', customerId: 'a', contractDate: '2026-12-04', contractAmount: 900000 },
    { id: 'deleted', customerId: 'a', contractDate: '2026-11-01', contractAmount: 700000, deletedAt: '2026-11-02' },
  ];
  const row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.contractAmount, 3500000); assert.equal(row.extraContractAmount, 500000);
  assert.equal(row.priorPaid, 200000); assert.deepEqual(row.payments, [100000, 0, 0, 0]); assert.equal(row.balance, 3200000);
  assert.equal(row.contractAmount - row.payments.reduce((a, b) => a + b, 0) - row.priorPaid, row.balance);
  assert.match(row.memo, /추가수임은 약정금액에 포함/);
  source.additionalContracts.push({ id: 'undated-extra', customerId: 'a', contractDate: '', contractAmount: 100000 });
  const uncertain = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(uncertain.extraContractAmount, null); assert.equal(uncertain.contractAmount, null); assert.equal(uncertain.balance, null);
});

test('legacy allocation and detailed recovery credit extinguish debt without becoming a second cash receipt or a guessed success fee', () => {
  const { source, customer, pay, recovery } = fixture(); customer('a'); pay('normal', 'a');
  recovery('legacy', 'a', { accountingVersion: 1, installmentAmount: 9999999, successFeeAmount: 9999999, recoveryDate: '2026-11-15' });
  recovery('detailed', 'a', { successFeeAmount: 300000, installmentAmount: 200000 });
  recovery('detailed', 'a', { successFeeAmount: 9999999, installmentAmount: 9999999 });
  recovery('future', 'a', { recoveryDate: '2026-12-04', successFeeAmount: 500000, installmentAmount: 300000 });
  recovery('deleted', 'a', { deletedAt: '2026-11-21', successFeeAmount: 500000, installmentAmount: 300000 });
  source.recoveryAllocations = [
    { id: 'a1', recoveryId: 'legacy', customerId: 'a', paymentId: 'normal', amount: 100000 },
    { id: 'a1', recoveryId: 'legacy', customerId: 'a', paymentId: 'normal', amount: 9999999 },
    { id: 'a2', recoveryId: 'legacy', customerId: 'a', paymentId: 'other-schedule', amount: 50000 },
    { id: 'v2-shadow', recoveryId: 'detailed', customerId: 'a', paymentId: 'normal', amount: 9000000 },
    { id: 'deleted-credit', recoveryId: 'deleted', customerId: 'a', amount: 9000000 },
    { id: 'orphan-credit', recoveryId: 'missing', customerId: 'a', amount: 9000000 },
  ];
  source.recoverySplits = [
    { recoveryId: 'legacy', customerId: 'a', successFee: 400000 },
    { recoveryId: 'legacy', customerId: 'a', successFee: 9999999 },
    { recoveryId: 'detailed', customerId: 'a', successFee: 9999999 },
  ];
  pay('recovery-shadow', 'a', { scheduleType: '환수', sourceRecoveryId: 'legacy', paidAmount: 1000000 });
  const before = JSON.stringify(source), row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.deepEqual(row.payments, [100000, 0, 0, 0]); assert.equal(row.receiptCount, 1);
  assert.equal(row.recoverySuccessFee, 700000); assert.equal(row.priorPaid, 350000); assert.equal(row.balance, 2550000);
  assert.equal(row.contractAmount - row.payments[0] - row.priorPaid, row.balance);
  assert.equal(JSON.stringify(source), before);
});

test('recovery-only explicit fees stay visible, legacy fee guesses stay absent and uncertain credits never claim a known balance', () => {
  const { source, customer, recovery } = fixture(); customer('a');
  recovery('fee-only', 'a', { successFeeAmount: 250000, installmentAmount: 0 });
  let row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.recoverySuccessFee, 250000); assert.deepEqual(row.payments, [0, 0, 0, 0]); assert.equal(row.receiptCount, 0); assert.equal(row.balance, 3000000);
  source.recoveries = [{ ...source.recoveries[0], accountingVersion: 1, successFeeAmount: 999999 }];
  row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.recoverySuccessFee, null); assert.equal(row.balance, 3000000); assert.match(row.memo, /명시된 환수 성공보수 확인 필요/);
  source.recoveries = [{ ...source.recoveries[0], accountingVersion: 2, successFeeAmount: 0, installmentAmount: null }];
  row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.recoverySuccessFee, 0); assert.equal(row.balance, null); assert.equal(row.priorPaid, null); assert.match(row.memo, /환수 충당금/);
});

test('each receipt uses its recorded channel, cash is annotated and unknown channels never get forced into bank cash', () => {
  const { source, customer, pay } = fixture(); customer('a');
  for (const [index, paymentMethod] of ['계좌이체', '현금', '카드', '로피결제', '캐피탈'].entries()) pay(`p-${index}`, 'a', { paymentMethod, paidAmount: (index + 1) * 100 });
  let report = buildContractLedgerReport(source), row = report.sheets[0].rows[0];
  assert.deepEqual(row.payments, [300, 300, 400, 500]); assert.equal(row.receiptCount, 5); assert.match(row.memo, /현금 입금 포함/);
  pay('unknown', 'a', { paymentMethod: '기타', paidAmount: 600 });
  report = buildContractLedgerReport(source); row = report.sheets[0].rows[0];
  assert.deepEqual(row.payments, [null, null, null, null]); assert.equal(report.unknownMethodCount, 1);
  assert.equal(row.balance, 2997900); assert.equal(row.priorPaid, null); assert.match(row.memo, /결제방식 확인 필요/);
});

test('missing or invalid completed amounts and undated cash remain uncertain; explicit zero never uses the planned amount', () => {
  const { source, customer, pay } = fixture(); customer('a'); pay('zero', 'a', { paidAmount: 0, dueAmount: 100000 });
  let report = buildContractLedgerReport(source), row = report.sheets[0].rows[0];
  assert.deepEqual(row.payments, [0, 0, 0, 0]); assert.equal(row.balance, 3000000); assert.equal(report.missingAmountCount, 0);
  for (const amount of [null, undefined, -1, NaN, Infinity, '100000']) {
    source.payments = [{ ...source.payments[0], paidAmount: amount }];
    report = buildContractLedgerReport(source); row = report.sheets[0].rows[0];
    assert.equal(row.payments[0], null); assert.equal(row.balance, null); assert.equal(report.missingAmountCount, 1);
  }
  source.payments = []; pay('dated', 'a'); pay('undated', 'a', { paidDate: '', paidAmount: 50000 });
  report = buildContractLedgerReport(source); row = report.sheets[0].rows[0];
  assert.equal(report.undatedReceiptCount, 1); assert.equal(row.balance, null); assert.equal(row.priorPaid, null);
  assert.deepEqual(row.payments, [100000, 0, 0, 0]); assert.equal(row.receiptCount, 1);
});

test('contract status follows the as-of balance, preserves zero-fee real cash and gives accident status precedence', () => {
  const { source, customer, pay } = fixture();
  customer('ongoing'); pay('ongoing-cash', 'ongoing');
  customer('paid'); pay('paid-cash', 'paid', { paidAmount: 3000000 });
  customer('zero-fee', { contractAmount: 0 }); pay('zero-fee-cash', 'zero-fee');
  customer('unknown-fee', { contractAmount: null }); pay('unknown-cash', 'unknown-fee');
  customer('accident', { isAccident: true, accidentContractAmount: 100000, accidentMarkedAt: '2026-11-01' });
  pay('accident-cash', 'accident');
  const rows = new Map(buildContractLedgerReport(source).sheets[0].rows.map(row => [row.clientName, row]));
  assert.equal(rows.size, 5);
  assert.equal(rows.get('합성 고객 ongoing').status, '진행');
  assert.equal(rows.get('합성 고객 paid').status, '종결');
  assert.equal(rows.get('합성 고객 paid').paymentStatus, '완납');
  assert.equal(rows.get('합성 고객 paid').overdueDays, 0);
  assert.equal(rows.get('합성 고객 zero-fee').status, '종결');
  assert.equal(rows.get('합성 고객 zero-fee').paymentStatus, '초과입금');
  assert.equal(rows.get('합성 고객 zero-fee').balance, -100000);
  assert.deepEqual(rows.get('합성 고객 zero-fee').payments, [100000, 0, 0, 0]);
  assert.equal(rows.get('합성 고객 unknown-fee').status, '확인 필요');
  assert.equal(rows.get('합성 고객 unknown-fee').balance, null);
  assert.equal(rows.get('합성 고객 accident').status, '사고자');
  assert.equal(rows.get('합성 고객 accident').balance, 0);
});

test('employee natural order does not merge canonically equivalent but distinct names or widen defensive own-only scope', () => {
  const { source, customer, pay } = fixture(), composed = '가', decomposed = '\u1100\u1161';
  source.staffNames = ['직원10', decomposed, '직원2', composed];
  customer('nfc', { manager: composed }); customer('nfd', { manager: decomposed }); pay('nfc-paid', 'nfc'); pay('nfd-paid', 'nfd');
  let report = buildContractLedgerReport(source);
  assert.equal(report.sheets[0].rows.length, 2); assert.equal(report.sheets.filter(sheet => [composed, decomposed].includes(sheet.name)).length, 2);
  assert.equal(report.sheets.find(sheet => sheet.name === composed).rows[0].clientName, '합성 고객 nfc');
  assert.equal(report.sheets.find(sheet => sheet.name === decomposed).rows[0].clientName, '합성 고객 nfd');
  const names = report.sheets.map(sheet => sheet.name); assert.ok(names.indexOf('직원2') < names.indexOf('직원10'));
  source.manager = false; source.staffNames = [decomposed, composed]; report = buildContractLedgerReport(source);
  assert.equal(report.sheets.length, 1); assert.equal(report.sheets[0].name, decomposed);
  assert.deepEqual(report.sheets[0].rows.map(row => row.clientName), ['합성 고객 nfd']);
  assert.equal(report.missingClientCount, 0);
});

test('as-of accident adjustments require their recorded change date and preserve the original base before that date', () => {
  const { source, customer, pay } = fixture();
  customer('a', { isAccident: true, accidentContractAmount: 1500000, accidentMarkedAt: '2026-12-04' }); pay('paid', 'a');
  let row = buildContractLedgerReport(source).sheets[0].rows[0]; assert.equal(row.contractAmount, 3000000); assert.equal(row.balance, 2900000);
  source.customers[0].accidentMarkedAt = '2026-12-01'; row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.contractAmount, 1500000); assert.equal(row.balance, 1400000); assert.match(row.memo, /사고자 조정/);
  source.customers[0].accidentMarkedAt = ''; row = buildContractLedgerReport(source).sheets[0].rows[0];
  assert.equal(row.contractAmount, null); assert.equal(row.balance, null); assert.match(row.memo, /변경일 확인 필요/);
});

test('Korean date boundaries, invalid period rejection and unmatched receipts do not fabricate a customer join', () => {
  assert.equal(ledgerDate('2026-10-31T15:00:00Z'), '2026-11-01'); assert.equal(ledgerDate('2026-12-03T15:00:00Z'), '2026-12-04');
  assert.equal(ledgerDate('2026-11-10T10:30'), '2026-11-10'); assert.equal(ledgerDate('2026-02-30'), '');
  const { source, customer, pay } = fixture(); customer('a');
  pay('start', 'a', { paidDate: '2026-10-31T15:00:00Z' }); pay('after', 'a', { paidDate: '2026-12-03T15:00:00Z' });
  pay('orphan', 'unknown-customer', { paidDate: '2026-11-10' });
  const report = buildContractLedgerReport(source); assert.equal(report.sheets[0].rows[0].receiptCount, 1); assert.equal(report.missingClientCount, 1);
  assert.throws(() => buildContractLedgerReport({ ...source, start: '2026-02-30' }), /시작일/);
  assert.throws(() => buildContractLedgerReport({ ...source, start: '2027-01-01' }), /시작일/);
});
