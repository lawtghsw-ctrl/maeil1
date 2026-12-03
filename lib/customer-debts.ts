import {findLikelyDuplicate, type ParsedDebtItem} from "@/lib/debt-parsers";
import type {LoanKind1} from "@/lib/debt-parsers/types";

export type CustomerDebtRow = {
  id: string;
  kind1: LoanKind1;
  kind2?: string;
  lender?: string;
  executedAt?: string;
  balance: number;
  note?: string;
  originalAmount?: number;
  monthlyPayment?: number;
  interestRate?: number;
  securedAmount?: number;
  source?: "manual" | "file";
  sourceFileName?: string;
};

export type CustomerDebtSheet = {
  rows: CustomerDebtRow[];
  version: number;
};

export function formatDebtThousands(balance: number): string {
  return balance === 0 ? "" : (balance / 1000).toLocaleString("ko-KR", {maximumFractionDigits: 3});
}

export function parseDebtThousands(value: string): number | null {
  const normalized = value.replace(/,/g, "").trim();
  if (!normalized) return 0;
  if (!/^\d+(?:\.\d{0,3})?$/.test(normalized)) return null;
  const balance = Math.round(Number(normalized) * 1000);
  return Number.isSafeInteger(balance) && balance >= 0 ? balance : null;
}

export function mergeImportedDebts(
  existing: CustomerDebtRow[],
  imported: ParsedDebtItem[],
  fileName: string,
  createId = () => crypto.randomUUID(),
) {
  const rows = [...existing];
  let duplicates = 0;
  for (const item of imported) {
    if (findLikelyDuplicate(item, rows)) {
      duplicates += 1;
      continue;
    }
    rows.push({...item, id: createId(), source: "file", sourceFileName: item.sourceFileName || fileName});
  }
  return {rows, added: rows.length - existing.length, duplicates};
}
