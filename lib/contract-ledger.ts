export interface LedgerCustomer {
  id: string;
  name: string;
  manager: string;
  contractDate: string;
  createdAt?: string;
  /** Raw base contract amount. Derived store inputs may supply baseContractAmount. */
  contractAmount: number | null;
  baseContractAmount?: number | null;
  isAccident?: boolean;
  accidentContractAmount?: number | null;
  accidentMarkedAt?: string;
  memo?: string;
  deletedAt?: string | null;
}
export interface LedgerPayment {
  id: string;
  customerId: string;
  paidDate: string;
  paidAmount: number | null;
  status: string;
  paymentMethod?: string;
  scheduleType?: string;
  sourceRecoveryId?: string;
  deletedAt?: string | null;
}
export interface LedgerAdditionalContract {
  id: string;
  customerId: string;
  contractDate: string;
  contractAmount: number | null;
  deletedAt?: string | null;
}
export interface LedgerRecovery {
  id: string;
  customerId: string;
  recoveryDate: string;
  accountingVersion?: number;
  amount?: number | null;
  successFeeAmount?: number | null;
  installmentAmount?: number | null;
  deletedAt?: string | null;
}
export interface LedgerAllocation {
  id: string;
  recoveryId: string;
  customerId: string;
  paymentId?: string;
  amount: number | null;
}
export interface LedgerSplit {
  recoveryId: string;
  customerId: string;
  successFee: number | null;
}
export interface ContractLedgerSource {
  firmName: string;
  start: string;
  end: string;
  manager: boolean;
  staffNames: string[];
  customers: LedgerCustomer[];
  payments: LedgerPayment[];
  additionalContracts: LedgerAdditionalContract[];
  recoveries: LedgerRecovery[];
  recoveryAllocations: LedgerAllocation[];
  recoverySplits: LedgerSplit[];
}
export interface ContractLedgerRow {
  staff: string;
  contractDate: string;
  caseType: string;
  clientName: string;
  status: string;
  /** Base plus additional contracts through the cutoff, including the I-column amount. */
  contractAmount: number | null;
  extraContractAmount: number | null;
  recoverySuccessFee: number | null;
  payments: [number | null, number | null, number | null, number | null];
  /** Earlier cash plus recovery credits, never additional bank receipts. */
  priorPaid: number | null;
  balance: number | null;
  lastPaymentDate: string;
  overdueDays: number | null;
  receiptCount: number;
  paymentStatus: string;
  memo: string;
}
export interface ContractLedgerSheet { name: string; rows: ContractLedgerRow[]; staffNames: string[] }
export interface ContractLedgerReport {
  start: string;
  end: string;
  sheets: ContractLedgerSheet[];
  missingAmountCount: number;
  undatedReceiptCount: number;
  unknownMethodCount: number;
  missingClientCount: number;
}

function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.slice(0, 4) === "0000") return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
/** Date-only values remain business days. Timestamp inputs use the Korean calendar. */
export function ledgerDate(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return validDay(value) ? value : "";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) || !validDay(value.slice(0, 10))) return "";
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}+09:00`;
  const date = new Date(zoned);
  return Number.isFinite(date.getTime()) ? new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10) : "";
}
function money(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function receiptDescription(date: string, amount: number | null): string {
  return `${date || "입금일 미입력·오류"} · ${amount === null ? "실입금액 미입력·오류" : `${amount.toLocaleString("ko-KR")}원`}`;
}
function unique<T extends { id: string }>(values: readonly T[]): T[] {
  const rows = new Map<string, T>();
  for (const row of values) if (row.id && !rows.has(row.id)) rows.set(row.id, row);
  return [...rows.values()];
}
function byCustomer<T extends { customerId: string }>(values: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of values) {
    const group = grouped.get(row.customerId) ?? [];
    group.push(row);
    grouped.set(row.customerId, group);
  }
  return grouped;
}
const paymentColumns = new Map<string, number>([
  ["계좌이체", 0], ["현금", 0], ["카드", 1], ["로피결제", 2], ["캐피탈", 3],
]);

/** Read-only customer ledger. Cash, revenue classification and debt credits stay distinct. */
export function buildContractLedgerReport(source: ContractLedgerSource): ContractLedgerReport {
  if (!validDay(source.start) || !validDay(source.end) || source.start > source.end) throw new Error("원장 시작일과 종료일을 확인해주세요.");
  const customers = unique(source.customers).filter(row => !row.deletedAt && (source.manager || row.manager === source.staffNames[0]));
  const customerIds = new Set(customers.map(row => row.id));
  const completed = unique(source.payments).filter(row => !row.deletedAt && row.status === "완료" && row.scheduleType !== "환수" && !row.sourceRecoveryId);
  const paymentsByCustomer = byCustomer(completed.filter(row => customerIds.has(row.customerId)));
  const extrasByCustomer = byCustomer(unique(source.additionalContracts).filter(row => !row.deletedAt));
  const recoveriesByCustomer = byCustomer(unique(source.recoveries).filter(row => !row.deletedAt));
  const allocations = unique(source.recoveryAllocations);
  const allocationsByRecovery = new Map<string, LedgerAllocation[]>();
  for (const allocation of allocations) {
    const group = allocationsByRecovery.get(allocation.recoveryId) ?? [];
    group.push(allocation);
    allocationsByRecovery.set(allocation.recoveryId, group);
  }
  const splits = new Map<string, LedgerSplit>();
  for (const split of source.recoverySplits) if (!splits.has(split.recoveryId)) splits.set(split.recoveryId, split);
  let missingAmountCount = 0, undatedReceiptCount = 0, unknownMethodCount = 0, missingClientCount = 0;
  for (const payment of completed) {
    const date = ledgerDate(payment.paidDate);
    if (!customerIds.has(payment.customerId)) {
      if (source.manager && date && date >= source.start && date <= source.end) missingClientCount++;
    } else if (!date) undatedReceiptCount++;
  }
  const rows: ContractLedgerRow[] = [];
  for (const customer of customers) {
    const receipts = (paymentsByCustomer.get(customer.id) ?? []).filter(payment => {
      const date = ledgerDate(payment.paidDate);
      return !date || date <= source.end;
    });
    const period = receipts.filter(payment => {
      const date = ledgerDate(payment.paidDate);
      return !!date && date >= source.start;
    });
    const recoveries = (recoveriesByCustomer.get(customer.id) ?? []).filter(recovery => {
      const date = ledgerDate(recovery.recoveryDate);
      return !date || date <= source.end;
    });
    const periodRecoveries = recoveries.filter(recovery => ledgerDate(recovery.recoveryDate) >= source.start);
    if (!period.length && !periodRecoveries.length) continue;
    const notes: string[] = [];
    let extraContractAmount: number | null = 0;
    for (const extra of extrasByCustomer.get(customer.id) ?? []) {
      const date = ledgerDate(extra.contractDate);
      if (date && date > source.end) continue;
      const amount = money(extra.contractAmount);
      if (!date || amount === null) {
        extraContractAmount = null;
        notes.push(`추가계약 금액·계약일 확인 필요: ${[
          !date ? "추가계약일 미입력·오류" : date,
          amount === null ? "추가수임액 미입력·오류" : `${amount.toLocaleString("ko-KR")}원`,
        ].join(" · ")}`);
      } else if (extraContractAmount !== null) extraContractAmount += amount;
    }
    const baseAmount = money(customer.baseContractAmount === undefined ? customer.contractAmount : customer.baseContractAmount);
    let contractAmount = baseAmount === null || extraContractAmount === null ? null : baseAmount + extraContractAmount;
    if (customer.isAccident) {
      const changed = ledgerDate(customer.accidentMarkedAt);
      if (!changed) {
        contractAmount = null;
        notes.push("사고자 계약금액 변경일 확인 필요: 변경일이 없어 종료일 기준 조정금액 적용 여부를 판단할 수 없습니다.");
      } else if (changed <= source.end) {
        contractAmount = money(customer.accidentContractAmount);
        if (contractAmount === null) notes.push("약정금액 확인 필요: 사고자 조정 계약금액 미입력·오류");
        notes.push("사고자 조정 계약금액 적용");
      }
    }
    if (contractAmount === null) {
      if (baseAmount === null) notes.push("약정금액 확인 필요: 기본 계약금액 미입력·오류");
      notes.push("기준일 계약금액 확인 필요: 기본·추가계약 또는 사고자 조정금액을 확정할 수 없습니다.");
    }
    if (extraContractAmount !== null && extraContractAmount > 0) notes.push("추가수임은 약정금액에 포함");
    let recoveryCredit: number | null = 0, recoverySuccessFee: number | null = 0;
    for (const recovery of recoveries) {
      const date = ledgerDate(recovery.recoveryDate);
      let credit: number | null = 0, fee: number | null;
      const creditReasons: string[] = [];
      let feeReason = "";
      if ((recovery.accountingVersion ?? 1) === 2) {
        credit = money(recovery.installmentAmount);
        fee = money(recovery.successFeeAmount);
        if (credit === null) creditReasons.push("환수 분납 충당금 미입력·오류");
        if (fee === null) feeReason = "성공보수 금액 미입력·오류";
      } else if ((recovery.accountingVersion ?? 1) === 1) {
        for (const allocation of allocationsByRecovery.get(recovery.id) ?? []) {
          const amount = money(allocation.amount);
          if (allocation.customerId !== customer.id || amount === null) {
            credit = null;
            creditReasons.push(allocation.customerId !== customer.id ? "환수 충당내역의 고객 연결 불일치" : "환수 충당금액 미입력·오류");
          }
          else if (credit !== null) credit += amount;
        }
        const split = splits.get(recovery.id);
        fee = split?.customerId === customer.id ? money(split.successFee) : null;
        if (fee === null) feeReason = !split ? "환수 성공보수 배분 내역 미등록"
          : split.customerId !== customer.id ? "성공보수 배분내역의 고객 연결 불일치" : "배분된 성공보수 금액 미입력·오류";
      } else {
        credit = null;
        fee = null;
        creditReasons.push("환수 회계 구분 확인 필요");
        feeReason = "환수 회계 구분 확인 필요";
      }
      if (!date || credit === null) {
        recoveryCredit = null;
        if (!date) creditReasons.push("환수일 미입력·오류");
        notes.push(`환수 충당금·환수일 확인 필요: ${[date, ...creditReasons].filter(Boolean).join(" · ")}`);
      } else if (recoveryCredit !== null) recoveryCredit += credit;
      if (date && date >= source.start) {
        if (fee === null) {
          recoverySuccessFee = null;
          notes.push(`명시된 환수 성공보수 확인 필요: ${date} · ${feeReason}`);
        } else if (recoverySuccessFee !== null) recoverySuccessFee += fee;
      }
    }
    const payments: ContractLedgerRow["payments"] = [0, 0, 0, 0];
    let cumulativeCash: number | null = 0, earlierCash: number | null = 0, lastPaymentDate = "", unknownChannel = false;
    for (const payment of receipts) {
      const date = ledgerDate(payment.paidDate), amount = money(payment.paidAmount);
      if (!date || amount === null) {
        cumulativeCash = null;
        if (!date || date < source.start) earlierCash = null;
        if (!date) notes.push(`입금일 미입력 내역 확인 필요: ${receiptDescription(date, amount)} (완료 회차의 입금일이 없어 기간·미수금을 확정할 수 없습니다.)`);
        if (amount === null) notes.push(`완료 실입금액 확인 필요: ${receiptDescription(date, amount)} (완료 회차의 실입금액이 없어 입금액·미수금을 확정할 수 없습니다.)`);
      } else {
        if (cumulativeCash !== null) cumulativeCash += amount;
        if (date < source.start && earlierCash !== null) earlierCash += amount;
        if (amount > 0 && date > lastPaymentDate) lastPaymentDate = date;
      }
      if (!date || date < source.start) continue;
      const channel = paymentColumns.get(payment.paymentMethod ?? "");
      if (channel === undefined) {
        unknownMethodCount++;
        unknownChannel = true;
        const method = payment.paymentMethod?.trim().slice(0, 80) || "미입력";
        notes.push(`결제방식 확인 필요: ${receiptDescription(date, amount)} · ‘${method}’ (계좌이체·카드·로피·캐피탈 중 분류 불가)`);
      } else if (amount === null) payments[channel] = null;
      else if (payments[channel] !== null) payments[channel]! += amount;
      if (amount === null) missingAmountCount++;
      if (payment.paymentMethod === "현금") notes.push("계좌이체액 열에 현금 입금 포함");
    }
    if (unknownChannel) payments.fill(null);
    const balance = contractAmount === null || cumulativeCash === null || recoveryCredit === null ? null : contractAmount - cumulativeCash - recoveryCredit;
    const priorPaid = earlierCash === null || recoveryCredit === null || unknownChannel ? null : earlierCash + recoveryCredit;
    const contractDate = ledgerDate(customer.contractDate) || ledgerDate(customer.createdAt);
    lastPaymentDate ||= contractDate;
    const overdueDays = balance === null || (balance > 0 && !lastPaymentDate) ? null : balance > 0
      ? Math.max(0, Math.floor((Date.parse(`${source.end}T00:00:00Z`) - Date.parse(`${lastPaymentDate}T00:00:00Z`)) / 86_400_000)) : 0;
    if (balance === null) notes.push("미수금·미수 경과일 확인 필요: 위 금액·일자 누락 또는 연결 오류로 종료일 기준 잔액을 확정할 수 없습니다.");
    else if (overdueDays === null) notes.push("미수 경과일 확인 필요: 마지막 납부일과 계약일이 모두 없어 경과일을 계산할 수 없습니다.");
    const paymentStatus = balance === null ? "확인 필요" : balance < 0 ? "초과입금" : balance === 0 ? "완납" : "미수";
    if (!customer.name) { missingClientCount++; notes.push("고객명 확인 필요: 고객명이 입력되어 있지 않습니다."); }
    const status = customer.isAccident ? "사고자" : balance === null ? "확인 필요" : balance <= 0 ? "종결" : "진행";
    rows.push({ staff: customer.manager || "", contractDate, caseType: "사채", clientName: customer.name || "", status,
      contractAmount, extraContractAmount, recoverySuccessFee, payments, priorPaid, balance, lastPaymentDate, overdueDays,
      receiptCount: period.length, paymentStatus, memo: [...new Set(notes)].join("\n"),
    });
  }
  rows.sort((a, b) => a.contractDate.localeCompare(b.contractDate) || a.staff.localeCompare(b.staff, "ko") || a.clientName.localeCompare(b.clientName, "ko"));
  // Names remain exact identity keys. NFC is used only for natural display order.
  const staffNames = [...new Set([...source.staffNames, ...customers.map(customer => customer.manager)].filter(name => typeof name === "string" && !!name.trim()))]
    .sort((a, b) => a.normalize("NFC").localeCompare(b.normalize("NFC"), "ko", { numeric: true }));
  const sheets: ContractLedgerSheet[] = source.manager ? [{ name: "전체", rows, staffNames },
    ...staffNames.map(name => ({ name, rows: rows.filter(row => row.staff === name), staffNames: [name] }))]
    : [{ name: source.staffNames[0] || "본인", rows, staffNames: source.staffNames.slice(0, 1) }];
  return { start: source.start, end: source.end, sheets, missingAmountCount, undatedReceiptCount, unknownMethodCount, missingClientCount };
}
