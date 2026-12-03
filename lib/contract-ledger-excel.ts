import type { CellValue, ConditionalFormattingOptions, Workbook, Worksheet, WorksheetModel } from "exceljs";
import template from "./templates/contract-ledger.json";
import { buildContractLedgerReport, type ContractLedgerRow, type ContractLedgerSheet, type ContractLedgerSource } from "./contract-ledger";

const UNKNOWN = "확인 필요";

function uniqueSheetName(name: string, used: Set<string>): string {
  const base = name.replace(/[\\/*?:\[\]\u0000-\u001f]/g, " ").replace(/^'+|'+$/g, "").trim() || "직원";
  let candidate = base.slice(0, 31), suffix = 1;
  while (used.has(candidate.toLocaleLowerCase())) {
    const tail = ` (${++suffix})`;
    candidate = `${base.slice(0, 31 - tail.length)}${tail}`;
  }
  used.add(candidate.toLocaleLowerCase());
  return candidate;
}

function sumKnown(values: Array<number | null>): number | null {
  return values.some(value => value === null) ? null : values.reduce<number>((sum, value) => sum + value!, 0);
}

function setFormula(sheet: Worksheet, address: string, formula: string, result: number | string | null) {
  sheet.getCell(address).value = result === null ? UNKNOWN : { formula, result };
}

function dateFormula(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return `DATE(${year},${month},${day})`;
}

function writeDetail(sheet: Worksheet, row: ContractLedgerRow, at: number, end: string) {
  const values: CellValue[] = [
    row.staff, row.contractDate.slice(0, 7), row.contractDate ? new Date(`${row.contractDate}T00:00:00Z`) : null,
    row.caseType?.normalize("NFC") ?? null, row.clientName.normalize("NFC"), null, row.status, row.contractAmount ?? UNKNOWN, row.extraContractAmount ?? UNKNOWN, row.recoverySuccessFee ?? UNKNOWN,
    ...row.payments.map(amount => amount ?? UNKNOWN), row.balance ?? UNKNOWN, row.overdueDays ?? UNKNOWN,
    row.receiptCount, row.paymentStatus, row.memo,
  ];
  values.forEach((value, column) => { sheet.getRow(at).getCell(column + 1).value = value === "" ? null : value; });
  if (row.contractDate) setFormula(sheet, `B${at}`, `TEXT(C${at},"yyyy-mm")`, row.contractDate.slice(0, 7));
  if (row.balance !== null && row.priorPaid !== null) {
    // The channel columns contain period cash. Earlier receipts still reduce the as-of balance.
    setFormula(sheet, `O${at}`, `H${at}-SUM(K${at}:N${at})-${row.priorPaid}`, row.balance);
  }
  if (row.overdueDays !== null && row.lastPaymentDate) {
    setFormula(sheet, `P${at}`, `IF(O${at}>0,MAX(0,${dateFormula(end)}-${dateFormula(row.lastPaymentDate)}),0)`, row.overdueDays);
  }
  if (row.paymentStatus !== "취소" && row.balance !== null && row.priorPaid !== null) {
    setFormula(sheet, `R${at}`, `IF(O${at}<0,"초과입금",IF(O${at}=0,"완납","미수"))`, row.paymentStatus);
  }
}

function writeSummary(sheet: Worksheet, at: number, rows: ContractLedgerRow[], first: number, last: number, staff?: string) {
  sheet.getCell(`A${at}`).value = staff ?? "총합계";
  const staffRange = `$A$${first}:$A$${last}`;
  const criteria = `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE($A${at},"~","~~"),"*","~*"),"?","~?")`;
  const totals: Array<[string, number | null]> = [
    ["H", sumKnown(rows.map(row => row.contractAmount))],
    ["I", sumKnown(rows.map(row => row.extraContractAmount))],
    ["J", sumKnown(rows.map(row => row.recoverySuccessFee))],
    ...["K", "L", "M", "N"].map((column, index) => [column, sumKnown(rows.map(row => row.payments[index]))] as [string, number | null]),
    ["O", sumKnown(rows.map(row => row.balance))], ["Q", rows.reduce((sum, row) => sum + row.receiptCount, 0)],
  ];
  for (const [column, result] of totals) {
    const range = `${column}$${first}:${column}$${last}`;
    const sum = staff === undefined ? `SUM(${range})` : `SUMIF(${staffRange},${criteria},${range})`;
    const unknown = staff === undefined ? `COUNTIF(${range},"${UNKNOWN}")` : `COUNTIFS(${staffRange},${criteria},${range},"${UNKNOWN}")`;
    setFormula(sheet, `${column}${at}`, `IF(${unknown}>0,"${UNKNOWN}",${sum})`, result);
  }
  const ageRange = `P$${first}:P$${last}`;
  const overdueCount = rows.some(row => row.overdueDays === null) ? null : rows.filter(row => row.overdueDays! >= 60).length;
  const count = staff === undefined ? `COUNTIF(${ageRange},">=60")` : `COUNTIFS(${staffRange},${criteria},${ageRange},">=60")`;
  const unknownAge = staff === undefined ? `COUNTIF(${ageRange},"${UNKNOWN}")` : `COUNTIFS(${staffRange},${criteria},${ageRange},"${UNKNOWN}")`;
  setFormula(sheet, `P${at}`, `IF(${unknownAge}>0,"${UNKNOWN}",${count})`, overdueCount);
}

function writeSheet(workbook: Workbook, spec: ContractLedgerSheet, name: string, end: string) {
  const sheet = workbook.addWorksheet(name);
  const model = JSON.parse(JSON.stringify(template.worksheet)) as WorksheetModel;
  model.id = sheet.id;
  model.name = name;
  sheet.model = model;
  const extraStaffRows = Math.max(0, spec.staffNames.length - 8);
  if (extraStaffRows) sheet.duplicateRow(12, extraStaffRows, true);
  const first = 14 + extraStaffRows;
  if (spec.rows.length > 1_048_576 - first + 1) throw new Error("엑셀 한 시트의 최대 행 수를 초과했습니다. 기간을 나누어 다운로드해주세요.");
  if (spec.rows.length > 1) sheet.duplicateRow(first, spec.rows.length - 1, true);
  const last = first + Math.max(1, spec.rows.length) - 1;
  spec.rows.forEach((row, index) => writeDetail(sheet, row, first + index, end));
  writeSummary(sheet, 4, spec.rows, first, last);
  // The original total row has these two zero cells; keep their supplied content.
  sheet.getCell("R4").value = 0;
  sheet.getCell("S4").value = 0;
  spec.staffNames.forEach((staff, index) => writeSummary(sheet, 5 + index, spec.rows.filter(row => row.staff === staff), first, last, staff));
  sheet.autoFilter = `A${first - 1}:S${last}`;
  sheet.removeConditionalFormatting(() => true);
  const formats = JSON.parse(JSON.stringify(template.worksheet.conditionalFormattings)) as typeof template.worksheet.conditionalFormattings;
  for (const format of formats) {
    if (format.ref === "A14:S14") {
      format.ref = `A${first}:S${last}`;
      for (const rule of format.rules) rule.formulae = rule.formulae.map(formula => formula.replace(/(\$[RP])14\b/g, `$1${first}`));
    }
    sheet.addConditionalFormatting(format as unknown as ConditionalFormattingOptions);
  }
  sheet.views = sheet.views.map(view => view.state === "frozen" ? { ...view, ySplit: first - 1, topLeftCell: `F${first}`, activeCell: `F${first}` } : view);
  return sheet;
}

/** Preserve the sanitized source form and supply only the authorized period's data. */
export async function buildContractLedgerWorkbook(source: ContractLedgerSource): Promise<Workbook> {
  const report = buildContractLedgerReport(source);
  const ExcelJS = await import("exceljs");
  const workbook = new (ExcelJS.default ?? ExcelJS).Workbook();
  workbook.creator = "LawPower";
  workbook.title = "영업2실 의뢰인별 원장";
  workbook.subject = `${report.start} ~ ${report.end} 입금내역`;
  workbook.description = `${source.firmName} · 기간 내 입금액 · ${report.end} 기준 누적 미수금`;
  workbook.calcProperties.fullCalcOnLoad = true;
  const usedNames = new Set<string>();
  for (const sheet of report.sheets) writeSheet(workbook, sheet, uniqueSheetName(sheet.name, usedNames), report.end);
  return workbook;
}

export async function downloadContractLedger(source: ContractLedgerSource, canDownload: () => boolean = () => true) {
  const bytes = await buildContractLedgerXlsx(source);
  if (!canDownload()) return;
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `원장_${source.start}_${source.end}.xlsx`;
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}

export async function buildContractLedgerXlsx(source: ContractLedgerSource): Promise<Uint8Array> {
  const workbook = await buildContractLedgerWorkbook(source);
  const bytes = await workbook.xlsx.writeBuffer();
  // ExcelJS uses Calibri for the Normal style. Retain the source font so its
  // unchanged Excel column widths render at the same physical width.
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(bytes);
  const styleFile = zip.file("xl/styles.xml");
  if (!styleFile) throw new Error("원장 서식을 확인할 수 없습니다.");
  const styles = await styleFile.async("string");
  const originalFont = template.normalFontXml;
  if (!originalFont || !/<fonts\b[^>]*>\s*<font>/.test(styles)) throw new Error("원장 기본 글꼴을 확인할 수 없습니다.");
  zip.file("xl/styles.xml", styles.replace(/(<fonts\b[^>]*>\s*)<font>[\s\S]*?<\/font>/, `$1${originalFont}`));
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}
