const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const root = path.resolve(__dirname, '..');
const template = require('../lib/templates/contract-ledger.json');

function load(options = {}) {
  const modules = new Map();
  function local(relative) {
    if (modules.has(relative)) return modules.get(relative).exports;
    if (relative.endsWith('.json')) return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
    const module = { exports: {} };
    modules.set(relative, module);
    const code = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: relative,
    }).outputText;
    new Function('require', 'module', 'exports', code)(name => {
      if (name === 'exceljs') return options.browserBundle ? require('exceljs/dist/exceljs.min.js') : ExcelJS;
      if (name === 'jszip') return JSZip;
      if (name.startsWith('@/') || name.startsWith('.')) {
        const target = name.startsWith('@/') ? name.slice(2) : path.posix.join(path.posix.dirname(relative), name);
        return local(target.endsWith('.json') ? target : target + '.ts');
      }
      throw new Error('Unexpected dependency/network: ' + name);
    }, module, module.exports);
    return module.exports;
  }
  return { ...local('lib/contract-ledger.ts'), ...local('lib/contract-ledger-excel.ts') };
}

function fixture() {
  const source = { firmName: '합성 사채 로펌', start: '2026-12-01', end: '2026-12-31', manager: true,
    staffNames: ['TEST1', 'TEST2', 'TEST3', 'TEST4', 'TEST5', 'TEST6'],
    customers: [], payments: [], additionalContracts: [], recoveries: [], recoveryAllocations: [], recoverySplits: [],
  };
  function customer(id, staff, amount, extra = {}) {
    source.customers.push({ id, manager: staff, name: '합성 고객 ' + id, contractDate: '2026-12-03', contractAmount: amount, ...extra });
  }
  function payment(id, customerId, amount, date, method = '계좌이체', extra = {}) {
    source.payments.push({ id, customerId, paidAmount: amount, paidDate: date, paymentMethod: method, status: '완료', ...extra });
  }
  customer('bank', 'TEST1', 1000000, { contractDate: '2026-09-01' });
  source.additionalContracts.push({ id: 'bank-extra', customerId: 'bank', contractDate: '2026-12-05', contractAmount: 200000 });
  source.recoveries.push({ id: 'bank-recovery', customerId: 'bank', recoveryDate: '2026-12-06', accountingVersion: 2, amount: 150000, successFeeAmount: 50000, installmentAmount: 100000 });
  payment('bank-before', 'bank', 200000, '2026-11-30');
  payment('bank-start', 'bank', 100000, '2026-12-01');
  payment('bank-second', 'bank', 150000, '2026-12-15');
  payment('bank-future', 'bank', 700000, '2027-01-01');
  payment('bank-scheduled', 'bank', 600000, '2026-12-02', '계좌이체', { status: '예정' });
  customer('card', 'TEST2', 200000);
  payment('card-start', 'card', 120000, '2026-11-30T15:00:00Z', '카드');
  customer('lofi', 'TEST3', 300000);
  payment('lofi-end', 'lofi', 300000, '2026-12-31T14:59:59Z', '로피결제');
  customer('capital', 'TEST4', 400000);
  payment('capital-paid', 'capital', 450000, '2026-12-05', '캐피탈');
  customer('recovery-only', 'TEST5', 100000);
  source.recoveries.push({ id: 'recovery-only', customerId: 'recovery-only', recoveryDate: '2026-12-07', accountingVersion: 2, amount: 100000, successFeeAmount: 0, installmentAmount: 100000 });
  customer('zero', 'TEST5', 0);
  payment('zero-paid', 'zero', 0, '2026-12-08');
  customer('old-only', 'TEST1', 400000, { contractDate: '2026-02-01' });
  payment('old-only-paid', 'old-only', 100000, '2026-11-01');
  return { source, customer, payment };
}

const detailHeaders = ['담당', '월', '계약일', '사건', '의뢰인', '입금자명', '상태', '약정금액', '추가수임', '환수성공보수', '계좌이체액', '카드결제액', '로피결제액', '캐피탈', '미수금', '미수 경과일', '입금 건수', '구분', '비고'];
const value = cell => cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
function detail(sheet, name, first = 14) {
  for (let row = first; row <= sheet.rowCount; row++) if (sheet.getCell(row, 5).value === name) return row;
  throw new Error('Missing synthetic customer: ' + name);
}
async function reopen(bytes) { const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(bytes); return workbook; }

test('actual workbook preserves the original A:S form, summary styles and all staff sheets without old source records', async () => {
  const api = load(), { source } = fixture(), before = JSON.stringify(source);
  const workbook = await api.buildContractLedgerWorkbook(source), all = workbook.worksheets[0];
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['전체', ...source.staffNames]);
  assert.equal(all.getCell('A1').value, '영업2실 의뢰인별 원장');
  assert.deepEqual(all.getRow(13).values.slice(1), detailHeaders);
  assert.equal(all.getCell('P3').value, '60일 이상 미수 건수');
  for (const row of template.worksheet.rows.filter(row => row.number <= 13)) assert.equal(all.getRow(row.number).height, row.height);
  for (const column of template.worksheet.cols) for (let at = column.min; at <= column.max; at++) assert.equal(all.getColumn(at).width, column.width);
  for (const cell of template.worksheet.rows.find(row => row.number === 14).cells) assert.deepEqual(all.getCell(cell.address).style, cell.style);
  assert.equal(all.views[0].xSplit, 5); assert.equal(all.views[0].ySplit, 13); assert.equal(all.views[0].topLeftCell, 'F14');
  assert.equal(all.autoFilter, 'A13:S19');
  assert.equal(value(all.getCell('H4')), 2200000);
  assert.equal(value(all.getCell('I4')), 200000); assert.equal(value(all.getCell('J4')), 50000);
  assert.equal(value(all.getCell('K4')), 250000); assert.equal(value(all.getCell('L4')), 120000);
  assert.equal(value(all.getCell('M4')), 300000); assert.equal(value(all.getCell('N4')), 450000);
  assert.equal(value(all.getCell('O4')), 680000); assert.equal(value(all.getCell('Q4')), 6);
  assert.match(all.getCell('K5').value.formula, /SUMIF/);
  for (let row = 14; row <= 19; row++) assert.equal(all.getCell(`F${row}`).value, null, 'real depositor is unavailable and must remain blank');
  assert.equal(workbook.getWorksheet('TEST6').getCell('A14').value, null);
  assert.equal(value(workbook.getWorksheet('TEST6').getCell('H4')), 0);
  for (const sheet of workbook.worksheets.slice(1)) {
    for (let row = 14; row <= sheet.rowCount; row++) if (sheet.getCell(`E${row}`).value) assert.equal(sheet.getCell(`A${row}`).value, sheet.name);
  }
  assert.ok(template.worksheet.rows.filter(row => row.number >= 5 && row.number <= 12 || row.number === 14).every(row => row.cells.every(cell => cell.value === undefined || cell.value === null)));
  assert.equal(template.worksheet.media.length, 0); assert.equal(template.worksheet.tables.length, 0);
  assert.equal(JSON.stringify(source), before);
});

test('saved/reopened balances subtract period cash and earlier cash/credits once, with I/J kept informational', async () => {
  const api = load(), { source } = fixture();
  const report = api.buildContractLedgerReport(source), bank = report.sheets[0].rows.find(row => row.clientName === '합성 고객 bank');
  assert.equal(bank.contractAmount, 1200000); assert.equal(bank.extraContractAmount, 200000); assert.equal(bank.recoverySuccessFee, 50000);
  assert.deepEqual(bank.payments, [250000, 0, 0, 0]); assert.equal(bank.priorPaid, 300000); assert.equal(bank.balance, 650000);
  const workbook = await reopen(await api.buildContractLedgerXlsx(source)), all = workbook.worksheets[0];
  const at = detail(all, bank.clientName);
  assert.equal(all.getCell(`H${at}`).value, 1200000); assert.equal(all.getCell(`I${at}`).value, 200000); assert.equal(all.getCell(`J${at}`).value, 50000);
  assert.equal(all.getCell(`O${at}`).value.formula, `H${at}-SUM(K${at}:N${at})-300000`);
  assert.doesNotMatch(all.getCell(`O${at}`).value.formula, new RegExp(`[IJ]${at}`));
  assert.equal(value(all.getCell(`O${at}`)), 650000); assert.equal(value(all.getCell(`P${at}`)), 16); assert.equal(value(all.getCell(`R${at}`)), '미수');
  assert.equal(value(all.getCell('O4')), 680000);
  for (const [name, balance, status, count] of [['lofi', 0, '완납', 1], ['capital', -50000, '초과입금', 1], ['zero', 0, '완납', 1], ['recovery-only', 0, '완납', 0]]) {
    const row = detail(all, '합성 고객 ' + name);
    assert.equal(value(all.getCell(`O${row}`)), balance, name);
    assert.equal(value(all.getCell(`R${row}`)), status, name);
    assert.equal(all.getCell(`Q${row}`).value, count, name);
    if (balance === 0) assert.equal(value(all.getCell(`P${row}`)), 0, name);
  }
  assert.equal(value(workbook.getWorksheet('TEST6').getCell('O4')), 0);
});

test('more than eight staff shift detail headers, frozen panes, filters, formulas and conditional formatting together', async () => {
  const api = load(), { source } = fixture();
  source.staffNames.push('TEST7', 'TEST8', 'TEST9', 'TEST10');
  const workbook = await reopen(await api.buildContractLedgerXlsx(source)), all = workbook.worksheets[0];
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['전체', ...source.staffNames]);
  assert.deepEqual(all.getRow(15).values.slice(1), detailHeaders);
  assert.equal(all.getCell('A14').value, 'TEST10');
  assert.equal(all.views[0].ySplit, 15); assert.equal(all.views[0].topLeftCell, 'F16');
  assert.equal(all.autoFilter, 'A15:S21');
  assert.match(all.getCell('K4').value.formula, /K\$16:K\$21/);
  assert.match(all.getCell('K14').value.formula, /\$A14/); assert.equal(value(all.getCell('K14')), 0);
  const formatting = all.model.conditionalFormattings.find(format => format.ref === 'A16:S21');
  assert.ok(formatting);
  assert.ok(formatting.rules.every(rule => rule.formulae.every(formula => /\$[RP]16/.test(formula))));
});

test('saved XML preserves the source typography and formatting while untrusted cells remain literal text', async () => {
  const api = load(), { source } = fixture();
  source.customers[0].name = '=HYPERLINK("https://example.invalid","합성")';
  source.customers[0].memo = '+SUM(A1:A2)';
  source.customers[0].manager = 'TEST*?~'; source.staffNames[0] = 'TEST*?~';
  const bytes = await api.buildContractLedgerXlsx(source), zip = await JSZip.loadAsync(bytes);
  const styles = await zip.file('xl/styles.xml').async('string'), xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.ok(styles.includes(template.normalFontXml)); assert.match(styles, /맑은 고딕/);
  assert.match(xml, /<pane[^>]*xSplit="5"[^>]*ySplit="13"[^>]*topLeftCell="F14"/);
  assert.match(xml, /<conditionalFormatting sqref="A14:S19"/);
  assert.match(xml, /<autoFilter ref="A13:S19"/);
  assert.equal(Object.keys(zip.files).some(name => /externalLinks|vbaProject|comments/i.test(name)), false);
  const workbook = await reopen(bytes), all = workbook.worksheets[0], at = detail(all, source.customers[0].name);
  assert.equal(all.getCell(`E${at}`).type, ExcelJS.ValueType.String); assert.equal(all.getCell(`E${at}`).value, source.customers[0].name);
  assert.equal(all.getCell(`S${at}`).type, ExcelJS.ValueType.String); assert.doesNotMatch(all.getCell(`S${at}`).value, /\+SUM\(A1:A2\)/);
  assert.equal(all.getCell(`A${at}`).type, ExcelJS.ValueType.String); assert.equal(all.getCell(`A${at}`).value, 'TEST*?~');
  assert.equal(all.getCell(`C${at}`).value.toISOString(), '2026-09-01T00:00:00.000Z');
  assert.equal(all.getCell(`K${at}`).type, ExcelJS.ValueType.Number); assert.equal(all.getCell(`K${at}`).value, 250000);
  assert.match(all.getCell('K5').value.formula, /SUBSTITUTE\(SUBSTITUTE\(SUBSTITUTE/);
});

test('actual browser ExcelJS bundle saves complete NFC Hangul in D/E and retains cached zero/status formulas', async () => {
  const api = load({ browserBundle: true }), { source } = fixture();
  source.customers[0].name = '합성고객'.normalize('NFD');
  const before = JSON.stringify(source);
  const workbook = await reopen(await api.buildContractLedgerXlsx(source));
  for (const name of ['전체', 'TEST1']) {
    const sheet = workbook.getWorksheet(name), at = detail(sheet, '합성고객');
    assert.equal(sheet.getCell(`D${at}`).value, '사채'); assert.equal(sheet.getCell(`D${at}`).value.normalize('NFC'), sheet.getCell(`D${at}`).value);
    assert.equal(sheet.getCell(`E${at}`).value, '합성고객'); assert.equal(value(sheet.getCell(`O${at}`)), 650000);
  }
  const zeroSheet = workbook.getWorksheet('TEST5');
  for (const name of ['zero', 'recovery-only']) {
    const row = detail(zeroSheet, '합성 고객 ' + name);
    assert.equal(value(zeroSheet.getCell(`O${row}`)), 0); assert.equal(value(zeroSheet.getCell(`P${row}`)), 0);
    assert.equal(value(zeroSheet.getCell(`R${row}`)), '완납');
  }
  assert.equal(JSON.stringify(source), before);
});

test('staff scope, empty periods and difficult sheet names keep safe valid sheets and zero-activity staff', async () => {
  const api = load(), { source } = fixture();
  source.manager = false; source.staffNames = ['TEST1', 'TEST2'];
  let workbook = await api.buildContractLedgerWorkbook(source);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['TEST1']);
  assert.equal(workbook.worksheets[0].getCell('A14').value, 'TEST1');
  const strings = [];
  workbook.worksheets[0].eachRow(row => row.eachCell(cell => { if (typeof cell.value === 'string') strings.push(cell.value); }));
  assert.equal(strings.some(value => /TEST2|합성 고객 card/.test(value)), false);
  source.manager = true; source.staffNames = ['전체', 'Sam', 'sam', 'Staff:*?/[x]', 'A'.repeat(80), 'a'.repeat(80), "'''", ''];
  workbook = await api.buildContractLedgerWorkbook(source);
  const names = workbook.worksheets.map(sheet => sheet.name);
  assert.equal(new Set(names.map(name => name.toLowerCase())).size, names.length);
  assert.ok(names.every(name => name.length <= 31 && name.length > 0 && !/[\\/*?:\[\]]/.test(name)));
  assert.ok(names.includes('전체 (2)')); assert.ok(names.some(name => /^sam \(2\)$/i.test(name)));
  const empty = fixture().source; empty.start = '2028-01-01'; empty.end = '2028-01-31';
  workbook = await reopen(await api.buildContractLedgerXlsx(empty));
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['전체', ...empty.staffNames]);
  for (const sheet of workbook.worksheets) {
    assert.equal(sheet.getCell('A14').value, null); assert.equal(sheet.autoFilter, 'A13:S14');
    for (const column of ['H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q']) assert.equal(value(sheet.getCell(`${column}4`)), 0);
  }
});

test('customer consultation memos never enter any sheet or ZIP entry and source memos remain intact', async () => {
  const api = load(), { source } = fixture();
  source.customers.forEach((customer, index) => { customer.memo = `PRIVATE_CUSTOMER_MEMO_${index}_민감한합성상담내용`; });
  const before = JSON.stringify(source), bytes = await api.buildContractLedgerXlsx(source);
  const workbook = await reopen(bytes);
  for (const sheet of workbook.worksheets) {
    sheet.eachRow(row => row.eachCell(cell => {
      if (typeof cell.value === 'string') assert.doesNotMatch(cell.value, /PRIVATE_CUSTOMER_MEMO_|민감한합성상담내용/, sheet.name + ' ' + cell.address);
    }));
    for (let row = 14; row <= sheet.rowCount; row++) {
      if (sheet.getCell(`E${row}`).value) assert.doesNotMatch(String(sheet.getCell(`S${row}`).value ?? ''), /PRIVATE_CUSTOMER_MEMO_|민감한합성상담내용/);
    }
  }
  const zip = await JSZip.loadAsync(bytes);
  for (const entry of Object.values(zip.files).filter(file => !file.dir)) {
    assert.doesNotMatch(await entry.async('string'), /PRIVATE_CUSTOMER_MEMO_|민감한합성상담내용/, entry.name);
  }
  const all = workbook.getWorksheet('전체'), bank = detail(all, '합성 고객 bank'), card = detail(all, '합성 고객 card');
  assert.equal(all.getCell(`K${bank}`).value, 250000); assert.equal(value(all.getCell(`O${bank}`)), 650000);
  assert.equal(all.getCell(`L${card}`).value, 120000); assert.equal(value(all.getCell(`O${card}`)), 80000);
  assert.equal(JSON.stringify(source), before);
});

test('exported S cells identify missing classification, dates and amounts while keeping financial fields explicit', async () => {
  const api = load(), { source, customer, payment } = fixture();
  customer('other-method', 'TEST6', 100000);
  payment('other-method-paid', 'other-method', 12345, '2026-12-12', '기타');
  customer('missing-date', 'TEST6', 200000);
  payment('dated-anchor', 'missing-date', 33000, '2026-12-20');
  payment('missing-date-paid', 'missing-date', 50000, '');
  customer('missing-amount', 'TEST6', 300000);
  payment('missing-amount-paid', 'missing-amount', null, '2026-12-22');
  const before = JSON.stringify(source), workbook = await reopen(await api.buildContractLedgerXlsx(source));
  for (const sheet of [workbook.getWorksheet('전체'), workbook.getWorksheet('TEST6')]) {
    const methodAt = detail(sheet, '합성 고객 other-method'), dateAt = detail(sheet, '합성 고객 missing-date'), amountAt = detail(sheet, '합성 고객 missing-amount');
    const methodNote = sheet.getCell(`S${methodAt}`).value;
    assert.match(methodNote, /결제방식/); assert.match(methodNote, /기타/);
    assert.match(methodNote, /2026-12-12/); assert.match(methodNote, /12,345|12345/);
    for (const column of ['K', 'L', 'M', 'N']) assert.equal(sheet.getCell(`${column}${methodAt}`).value, '확인 필요');
    assert.equal(value(sheet.getCell(`O${methodAt}`)), 87655);
    const dateNote = sheet.getCell(`S${dateAt}`).value;
    assert.match(dateNote, /입금일/); assert.match(dateNote, /미입력|누락/); assert.match(dateNote, /50,000|50000/);
    assert.equal(sheet.getCell(`K${dateAt}`).value, 33000); assert.equal(sheet.getCell(`O${dateAt}`).value, '확인 필요');
    const amountNote = sheet.getCell(`S${amountAt}`).value;
    assert.match(amountNote, /실입금액|실입금금액/); assert.match(amountNote, /미입력|금액 확인|금액.*확인 필요/); assert.match(amountNote, /2026-12-22/);
    assert.equal(sheet.getCell(`K${amountAt}`).value, '확인 필요'); assert.equal(sheet.getCell(`O${amountAt}`).value, '확인 필요');
  }
  assert.equal(JSON.stringify(source), before);
});
