// 파일 파싱 결과에만 사용하는 독립 타입입니다. 회사 설정이나 저장소에는 의존하지 않습니다.
export const LOAN_KIND1_OPTIONS = ["신용", "담보", "개인", "보증", "기타"] as const;
export type LoanKind1 = (typeof LOAN_KIND1_OPTIONS)[number];

export type ParsedDebtField =
  | "lender"
  | "kind1"
  | "kind2"
  | "executedAt"
  | "originalAmount"
  | "balance"
  | "monthlyPayment"
  | "interestRate"
  | "securedAmount"
  | "note";

export interface ParsedDebtItem {
  id: string;
  kind1: LoanKind1;
  kind2?: string;
  lender?: string;
  executedAt?: string;
  originalAmount?: number;
  balance: number; // 원 단위
  monthlyPayment?: number;
  interestRate?: number;
  securedAmount?: number;
  note?: string;
  source: "file";
  sourceFileName: string;
}
