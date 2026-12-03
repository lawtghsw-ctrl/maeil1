const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const {parseHTML} = require('linkedom');

const parserRoot = path.resolve(__dirname, '../lib/debt-parsers');

// Load the real TypeScript adapters with a real, local HTML parser. Only SheetJS is
// allowed outside this directory; auth, databases, upload services and network APIs
// are deliberately unavailable in this harness.
function parserRuntime({browser = true} = {}) {
  const cache = new Map();
  const templates = [];
  let sheetLoads = 0;
  let networkCalls = 0;
  const {document} = parseHTML('<!doctype html><html><body><p id="unchanged">existing page</p></body></html>');
  const before = document.toString();
  const denyNetwork = () => {networkCalls += 1; throw new Error('No network while parsing files');};
  const context = {
    Date, Math, Number, String, Array, Object, Promise, Error,
    fetch: denyNetwork,
    XMLHttpRequest: denyNetwork,
    WebSocket: denyNetwork,
    DOMParser: class {constructor() {throw new Error('DOMParser may load HTML resources');}},
    ...(browser ? {document: {
      createElement(tag) {
        assert.equal(tag, 'template', 'HTML is read only inside an unattached template');
        const template = document.createElement(tag);
        templates.push(template);
        return template;
      },
    }} : {}),
  };
  function load(file = 'index.ts') {
    const filename = path.resolve(parserRoot, file);
    assert.ok(filename.startsWith(parserRoot + path.sep), filename);
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = {exports: {}};
    cache.set(filename, module);
    const source = fs.readFileSync(filename, 'utf8');
    const output = ts.transpileModule(source, {compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
    }, fileName: filename}).outputText;
    function localRequire(request) {
      if (request === 'xlsx') {sheetLoads += 1; return require('xlsx');}
      assert.ok(request.startsWith('.'), `Unexpected dependency: ${request}`);
      return load(path.relative(parserRoot, path.resolve(path.dirname(filename), request + '.ts')));
    }
    vm.runInNewContext(output, {...context, module, exports: module.exports, require: localRequire}, {filename});
    return module.exports;
  }
  return {
    ...load(), load,
    get sheetLoads() {return sheetLoads;},
    get networkCalls() {return networkCalls;},
    assertDetached() {
      assert.equal(document.toString(), before, 'imported HTML must never replace or join the live document');
      for (const template of templates) assert.equal(template.isConnected, false);
      assert.equal(networkCalls, 0);
    },
  };
}

function file(name, contents) {
  return {name, text: async () => contents};
}

function table(id, rows, unit = '천원') {
  return `<table id="${id}"><caption>단위: ${unit}</caption><thead><tr><th>순번</th><th>구분</th><th>대출종류</th><th>기관명</th><th>발생일자</th><th>금액</th></tr></thead><tbody>${rows.map(row => `<tr>${row.map(value => `<td>${value}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function plain(value) {return JSON.parse(JSON.stringify(value));}

test('public parser loads without SheetJS, company configuration, or a browser', () => {
  const runtime = parserRuntime({browser: false});
  assert.equal(typeof runtime.parseDebtFile, 'function');
  assert.equal(typeof runtime.findLikelyDuplicate, 'function');
  assert.equal(runtime.sheetLoads, 0);
  assert.deepEqual(plain(runtime.load('types.ts').LOAN_KIND1_OPTIONS), ['신용', '담보', '개인', '보증', '기타']);
  assert.equal(runtime.networkCalls, 0);
});

test('credit4u primary HTML preserves decoded text, thousand-won precision and explicit cell units', async () => {
  const runtime = parserRuntime();
  const html = '<!doctype html><html><head><title>본인신용정보</title></head><body>' + table('debtListTable', [
    ['1', '개인대출정보', '신용대출(100)', '  가상&nbsp;은행 &amp; 금융 ', "'24.5.28", '1,234.567'],
    ['2', '담보', '주택담보대출', '가상저축은행', '2023/1/2', '1,001원'],
    ['3', '보증', '대위변제', '가상보증기관', '2022-12-03', '1.25만원'],
    ['', '', '', '', '', ''],
  ]) + table('grid2ListTable', [['1', 'fallback must not be included', '연체채권', '2020.1.1', '100', '1']]) + '</body></html>';
  const result = await runtime.parseDebtFile(file('CREDIT4U.HTML', html));
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 3);
  const [credit, secured, guarantee] = result.items;
  assert.deepEqual(plain({...credit, id: undefined}), {
    kind1: '신용', kind2: '신용대출(100)', lender: '가상 은행 & 금융', executedAt: '2024-05-28',
    balance: 1234567, originalAmount: 1234567, note: '개인대출정보', source: 'file', sourceFileName: 'CREDIT4U.HTML',
  });
  assert.equal(secured.kind1, '담보');
  assert.equal(secured.balance, 1001);
  assert.equal(secured.executedAt, '2023-01-02');
  assert.equal(guarantee.kind1, '보증');
  assert.equal(guarantee.balance, 12500);
  assert.equal(new Set(result.items.map(row => row.id)).size, 3);
  assert.equal(runtime.sheetLoads, 0);
  runtime.assertDetached();
});

test('credit4u HTML defaults to thousands but honors a table explicitly labeled won', async () => {
  const runtime = parserRuntime();
  const rawRow = [['1', '개인대출정보', '신용대출', '가상은행', '2024.5.28', '1234']];
  const won = await runtime.parseDebtFile(file('won.htm', table('debtListTable', rawRow, '원')));
  const thousands = await runtime.parseDebtFile(file('thousands.html', table('debtListTable', rawRow)));
  const noUnit = await runtime.parseDebtFile(file('old.html', table('debtListTable', rawRow).replace('<caption>단위: 천원</caption>', '')));
  assert.equal(won.items[0].balance, 1234);
  assert.equal(thousands.items[0].balance, 1234000);
  assert.equal(noUnit.items[0].balance, 1234000);
  runtime.assertDetached();
});

test('legacy creditor-change HTML sums principal and interest, keeps source note and strips only trailing phones', async () => {
  const runtime = parserRuntime();
  const result = await runtime.parseDebtFile(file('본인신용정보.html', table('grid2ListTable', [
    ['1', '가상자산관리 (02-0000-0000)', '신용대출', '24.1.2', '2,000.001', '50.999'],
    ['2', '가상금융(대부)', '보증채무', '2023.3.4', '1000원', '25원'],
    ['이 행은 표가 아님'],
  ])));
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].lender, '가상자산관리');
  assert.equal(result.items[0].originalAmount, 2000001);
  assert.equal(result.items[0].balance, 2051000);
  assert.equal(result.items[0].executedAt, '2024-01-02');
  assert.equal(result.items[0].note, '연체채권의 채권자 변동 현황에서 추출');
  assert.equal(result.items[1].lender, '가상금융(대부)');
  assert.equal(result.items[1].kind1, '보증');
  assert.equal(result.items[1].balance, 1025);
  runtime.assertDetached();
});

test('untrusted saved HTML stays in an unattached template and cannot run scripts or issue parser network calls', async () => {
  const runtime = parserRuntime();
  const html = `<html><head><base href="https://example.invalid/"><link rel="stylesheet" href="page.css">
    <style>@import url("style.css");body{background:url("track.png")}</style></head><body>
    <script>fetch("https://example.invalid/script");throw new Error("executed")</script>
    <img src="https://example.invalid/pixel" srcset="https://example.invalid/pixel2 2x" onerror="fetch('/onerror')">
    <iframe src="https://example.invalid/frame" srcdoc="<img src='/nested'>"></iframe>
    ${table('debtListTable', [['1', '개인대출정보', '신용대출', '가상은행', '2024.1.2', '1.234']])}</body></html>`;
  const result = await runtime.parseDebtFile(file('untrusted.html', html));
  assert.equal(result.ok, true);
  assert.equal(result.items[0].balance, 1234);
  const externalEntity = await runtime.parseDebtFile(file('entity.html', '<!doctype html [<!ENTITY remote SYSTEM "https://example.invalid/entity">]><p>&remote;</p>'));
  assert.equal(externalEntity.ok, false);
  assert.equal(externalEntity.items.length, 0);
  runtime.assertDetached();
});

test('CSV amount headers and cells retain won, thousand-won and ten-thousand-won units without changing raw notes', async () => {
  const runtime = parserRuntime();
  const csv = '금융기관명,대출구분,대출종류,대출원금(천원),대출잔액(천원),월납입금(원),담보설정액(만원),금리,비고\n' +
    '가상은행,신용,신용대출,"2,000","1,234.567",50001,10,4.5,"쉼표,와 줄바꿈\n메모"\n' +
    '가상저축은행,담보,주택담보대출,2만원,1001원,1.234천원,,3.1,두번째\n';
  const result = await runtime.parseDebtFile(file('일반채무.csv', csv));
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].originalAmount, 2000000);
  assert.equal(result.items[0].balance, 1234567);
  assert.equal(result.items[0].monthlyPayment, 50001);
  assert.equal(result.items[0].securedAmount, 100000);
  assert.equal(result.items[0].interestRate, 4.5);
  assert.equal(result.items[0].note, '쉼표,와 줄바꿈\n메모');
  assert.equal(result.items[1].originalAmount, 20000);
  assert.equal(result.items[1].balance, 1001);
  assert.equal(result.items[1].monthlyPayment, 1234);
  assert.equal(result.items[1].kind1, '담보');
  assert.ok(runtime.sheetLoads > 0);
  const provider = await runtime.parseDebtFile(file('크레딧포유.CSV', '\uFEFF' + csv));
  const withoutProvenance = items => plain(items.map(({id, sourceFileName, ...item}) => item));
  assert.deepEqual(withoutProvenance(provider.items), withoutProvenance(result.items));
  assert.equal(runtime.networkCalls, 0);
});

test('generic CSV without a unit keeps the source parser default of won and excludes empty rows', async () => {
  const runtime = parserRuntime();
  const result = await runtime.parseDebtFile(file('채무.csv', '금융회사,대출종류,대출원금,대출잔액\n가상은행,신용대출,10만원,1001\n,,,\n가상카드,신용카드,100,0\n'));
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].balance, 1001);
  assert.equal(result.items[0].originalAmount, 100000);
  assert.equal(result.items[1].balance, 0);
});

for (const [extension, bookType] of [['xlsx', 'xlsx'], ['xls', 'biff8']]) {
  test(`${extension} imports the first sheet, real Excel dates and exact numeric thousand-won amounts`, async () => {
    const runtime = parserRuntime();
    const XLSX = require('xlsx');
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['금융기관명', '대출구분', '대출종류', '대출실행일', '대출원금(원)', '대출잔액(천원)', '월상환액'],
      ['가상은행', '신용', '신용대출', new Date(2024, 4, 28), 2345678, 1234.567, 50001],
      ['가상보증기관', '보증', '보증부대출', '2022/12/3', 2000000, 0, 0],
      ['', '', '', '', '', '', ''],
    ]), '채무내역');
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['금융회사', '대출잔액'], ['다른시트미수입', 99999999],
    ]), '두번째');
    const bytes = XLSX.write(workbook, {bookType, type: 'array', cellDates: true});
    const result = await runtime.parseDebtFile({name: `본인신용정보.${extension}`, arrayBuffer: async () => bytes});
    assert.equal(result.ok, true);
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].executedAt, '2024-05-28');
    assert.equal(result.items[0].originalAmount, 2345678);
    assert.equal(result.items[0].balance, 1234567);
    assert.equal(result.items[0].monthlyPayment, 50001);
    assert.equal(result.items[1].kind1, '보증');
    assert.equal(result.items[1].balance, 0);
    assert.equal(runtime.networkCalls, 0);
  });
}

test('repeated uploads get fresh IDs but the same source duplicate decision, including the original principal-insensitive rule', async () => {
  const runtime = parserRuntime();
  const csv = '금융회사,대출종류,대출원금,대출잔액\n가상은행,신용대출,2000000,1000000';
  const first = await runtime.parseDebtFile(file('채무.csv', csv));
  const again = await runtime.parseDebtFile(file('채무.csv', csv));
  assert.notEqual(first.items[0].id, again.items[0].id);
  const existing = Object.freeze({...first.items[0], id: 'saved-row'});
  const before = JSON.stringify(existing);
  assert.equal(runtime.findLikelyDuplicate(again.items[0], [existing]), existing);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], originalAmount: 9999999}, [existing]), existing);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], lender: '다른은행'}, [existing]), undefined);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], kind2: '다른상품'}, [existing]), undefined);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], balance: 1100000}, [existing]), undefined);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], executedAt: '2024-01-02'}, [{...existing, executedAt: '2024-01-03'}]), undefined);
  assert.equal(runtime.findLikelyDuplicate({...again.items[0], balance: 1020000}, [existing]), existing);
  assert.equal(JSON.stringify(existing), before);
});

test('unrecognized, unreadable and unsupported files fail without fabricated rows or false attachment claims', async () => {
  const runtime = parserRuntime();
  for (const input of [
    file('empty.csv', ''),
    file('unrecognized.csv', '기타,제목\n대상아님,내용'),
    file('unrecognized.html', '<table><tr><td>인식되지 않는 표</td></tr></table>'),
    {name: 'broken.csv', text: async () => {throw new Error('read failed');}},
    {name: 'broken.xlsx', arrayBuffer: async () => {throw new Error('read failed');}},
    {name: 'broken.html', text: async () => {throw new Error('read failed');}},
    {name: 'unsupported.txt'},
  ]) {
    const result = await runtime.parseDebtFile(input);
    assert.equal(result.ok, false, input.name);
    assert.equal(result.items.length, 0, input.name);
    assert.ok(result.message, input.name);
  }
  const pdf = await runtime.parseDebtFile({name: 'unsupported.pdf', text() {throw new Error('Must not read unsupported PDF');}});
  assert.equal(pdf.ok, false);
  assert.equal(pdf.items.length, 0);
  assert.match(pdf.message, /지원하지 않습니다/);
  assert.match(pdf.message, /저장되지 않/);
  assert.doesNotMatch(pdf.message, /파일은 첨부/);
  const server = await parserRuntime({browser: false}).parseDebtFile(file('credit4u.html', table('debtListTable', [['1', '신용', '상품', '기관', '2024.1.1', '1']])));
  assert.equal(server.ok, false);
  assert.equal(server.items.length, 0);
  runtime.assertDetached();
});
