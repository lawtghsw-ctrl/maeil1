"use client";

import {useEffect, useRef, useState, type ChangeEvent, type DragEvent} from "react";
import {Paperclip, Plus, Save, Trash2} from "lucide-react";
import {Button, Card} from "@/components/ui";
import type {Customer} from "@/components/store";
import {createClient} from "@/lib/supabase/client";
import {parseDebtFile} from "@/lib/debt-parsers";
import {LOAN_KIND1_OPTIONS} from "@/lib/debt-parsers/types";
import {
  formatDebtThousands,
  mergeImportedDebts,
  parseDebtThousands,
  type CustomerDebtRow,
  type CustomerDebtSheet,
} from "@/lib/customer-debts";
import {won} from "@/lib/utils";

const supabase = createClient();
const fieldClass = "h-9 w-full min-w-0 rounded-lg border border-slate-200 bg-white px-2 text-sm outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100";
const allowedExtensions = ["html", "htm", "xlsx", "xls", "csv", "pdf"];

type Props = {
  customer: Customer;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
};

export function CustomerDebtStatus({customer, onDirtyChange, onBusyChange}: Props) {
  const [rows, setRows] = useState<CustomerDebtRow[]>([]);
  const [savedRows, setSavedRows] = useState<CustomerDebtRow[]>([]);
  const [version, setVersion] = useState(0);
  const [amountInputs, setAmountInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reload, setReload] = useState(0);
  const busyRef = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const invalidBalance = rows.some(row => amountInputs[row.id] !== undefined && parseDebtThousands(amountInputs[row.id]) === null);
  const dirty = invalidBalance || JSON.stringify(rows) !== JSON.stringify(savedRows);
  const total = rows.reduce((sum, row) => sum + row.balance, 0);
  const invalidTotal = !Number.isSafeInteger(total);
  const busy = saving || importing;

  useEffect(() => {onDirtyChange?.(dirty)}, [dirty, onDirtyChange]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setLoadError("");
      try {
        const result = await supabase.from("customer_debt_sheets")
          .select("rows,version").eq("customer_id", customer.id).maybeSingle();
        if (result.error) throw new Error(result.error.message);
        if (cancelled) return;
        const sheet = result.data as CustomerDebtSheet | null;
        const nextRows = sheet?.rows || [];
        setRows(nextRows);
        setSavedRows(nextRows);
        setVersion(sheet?.version || 0);
        setAmountInputs({});
        setError("");
        setMessage("");
        setConflict(false);
      } catch (failure) {
        if (!cancelled) setLoadError(failure instanceof Error ? failure.message : "채무현황을 불러오지 못했습니다.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {cancelled = true};
  }, [customer.id, reload]);

  function updateRow(id: string, patch: Partial<CustomerDebtRow>) {
    setRows(current => current.map(row => row.id === id ? {...row, ...patch} : row));
    setMessage("");
  }

  function changeBalance(id: string, value: string) {
    setAmountInputs(current => ({...current, [id]: value}));
    const balance = parseDebtThousands(value);
    if (balance !== null) updateRow(id, {balance});
  }

  function formatBalance(id: string) {
    setAmountInputs(current => {
      if (parseDebtThousands(current[id] || "") === null) return current;
      const next = {...current};
      delete next[id];
      return next;
    });
  }

  function addRow() {
    setRows(current => [...current, {
      id: crypto.randomUUID(), kind1: "신용", kind2: "", lender: "", executedAt: "", balance: 0, source: "manual",
    }]);
    setMessage("");
  }

  function removeRow(id: string) {
    setRows(current => current.filter(row => row.id !== id));
    setAmountInputs(current => {
      const next = {...current};
      delete next[id];
      return next;
    });
    setMessage("");
  }

  async function importFile(file: File) {
    if (busyRef.current || loading || loadError) return;
    setError("");
    setMessage("");
    const extension = file.name.toLowerCase().split(".").pop() || "";
    if (!allowedExtensions.includes(extension)) {
      setError("HTML, 엑셀, CSV 파일을 선택해주세요.");
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setError("20MB 이하 파일을 선택해주세요.");
      return;
    }
    busyRef.current = true;
    onBusyChange?.(true);
    setImporting(true);
    try {
      const result = await parseDebtFile(file);
      if (!result.ok || !result.items.length) {
        setError(result.message || "파일에서 채무정보를 찾지 못했습니다.");
        return;
      }
      const imported = mergeImportedDebts(rows, result.items, file.name);
      setRows(imported.rows);
      setMessage(`${file.name}에서 ${imported.added}건을 추가했습니다.${imported.duplicates ? ` 중복 의심 ${imported.duplicates}건은 제외했습니다.` : ""}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "파일 분석 중 오류가 발생했습니다.");
    } finally {
      busyRef.current = false;
      setImporting(false);
      onBusyChange?.(false);
    }
  }

  function dropFile(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files[0];
    if (file) void importFile(file);
  }

  async function save() {
    if (busyRef.current || invalidBalance || invalidTotal || loading || loadError) return;
    busyRef.current = true;
    onBusyChange?.(true);
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const result = await supabase.rpc("save_customer_debts", {
        p_customer_id: customer.id, p_rows: rows, p_expected_version: version,
      });
      if (result.error) {
        setConflict(result.error.code === "40001");
        throw new Error(result.error.message);
      }
      const saved = result.data as CustomerDebtSheet;
      if (!saved || !Array.isArray(saved.rows) || !Number.isInteger(saved.version)) {
        throw new Error("저장 결과를 확인하지 못했습니다. 다시 저장해주세요.");
      }
      setRows(saved.rows);
      setSavedRows(saved.rows);
      setVersion(saved.version);
      setAmountInputs({});
      setConflict(false);
      onDirtyChange?.(false);
      setMessage("채무현황을 저장했습니다.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "채무현황 저장에 실패했습니다.");
    } finally {
      busyRef.current = false;
      setSaving(false);
      onBusyChange?.(false);
    }
  }

  function reloadSaved() {
    if (dirty && !window.confirm("현재 입력을 취소하고 저장된 채무현황을 다시 불러올까요?")) return;
    setReload(current => current + 1);
  }

  if (loading) return <Card className="p-8 text-center text-sm text-slate-500">채무현황을 불러오는 중입니다.</Card>;
  if (loadError) return <Card className="space-y-3 border-red-200 p-4">
    <p className="text-sm text-red-700">채무현황을 불러오지 못했습니다. {loadError}</p>
    <Button variant="secondary" onClick={reloadSaved}>다시 불러오기</Button>
  </Card>;

  return <Card className="customer-debt-status overflow-hidden" >
    <div className="border-b border-slate-200 bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700">기대출리스트</div>
    <div className="space-y-3 p-3 sm:p-4">
      <fieldset disabled={busy} data-admin-save-pending={busy ? "true" : undefined} aria-busy={busy} className="m-0 min-w-0 space-y-3 border-0 p-0">
        <div onDragOver={event => {event.preventDefault(); if (!busyRef.current) setDragOver(true)}}
          onDragLeave={() => setDragOver(false)} onDrop={dropFile}
          className={`flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3 ${dragOver ? "border-blue-400 bg-blue-50" : "border-slate-200 bg-slate-50"}`}>
          <input ref={fileInput} type="file" className="hidden" accept=".html,.htm,.xlsx,.xls,.csv,.pdf" aria-label="채무정보 파일"
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              const file = event.target.files?.[0];
              if (file) void importFile(file);
              event.target.value = "";
            }}/>
          <Button variant="secondary" onClick={() => fileInput.current?.click()}><Paperclip size={14}/>{importing ? "분석 중…" : "파일 선택"}</Button>
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-slate-500">파일을 선택하거나 여기에 끌어다 놓으면 채무정보를 불러옵니다. (credit4u HTML 권장)</p>
          <Button variant="secondary" onClick={addRow}><Plus size={14}/>추가</Button>
          <a href="https://www.credit4u.or.kr:2443/debtcheck" target="_blank" rel="noreferrer" className="w-full text-xs font-semibold text-blue-600 underline">본인신용정보 열람서비스 바로가기 ↗</a>
        </div>

        <div className="customer-debt-scroll max-h-[360px] overflow-auto rounded-lg border border-slate-200">
          <table className="customer-debt-table w-full table-fixed text-sm">
            <colgroup>{[12, 20, 26, 18, 18, 6].map((width, index) => <col key={index} style={{width: `${width}%`}}/>)}</colgroup>
            <thead className="sticky top-0 z-10 bg-slate-50 text-left text-xs text-slate-500"><tr>
              {["구분1", "구분2", "금융사", "실행일", "잔액(천원)", "관리"].map(label => <th key={label} className="px-2 py-2 font-semibold">{label}</th>)}
            </tr></thead>
            <tbody>
              {rows.length === 0 && <tr><td colSpan={6} className="px-3 py-8 text-center text-sm text-slate-400">‘추가’ 버튼 또는 파일 불러오기로 채무를 등록해주세요.</td></tr>}
              {rows.map((row, index) => <tr key={row.id} className="border-t border-slate-100">
                <td data-label="구분1" className="p-2"><select aria-label={`${index + 1}번째 채무 구분1`} className={fieldClass} value={row.kind1}
                  onChange={event => updateRow(row.id, {kind1: event.target.value as CustomerDebtRow["kind1"]})}>
                  {LOAN_KIND1_OPTIONS.map(kind => <option key={kind}>{kind}</option>)}
                </select></td>
                <td data-label="구분2" className="p-2"><input aria-label={`${index + 1}번째 채무 구분2`} className={fieldClass} value={row.kind2 || ""} onChange={event => updateRow(row.id, {kind2: event.target.value})} placeholder="대출 상품명"/></td>
                <td data-label="금융사" className="customer-debt-lender p-2"><input aria-label={`${index + 1}번째 채무 금융사`} className={fieldClass} value={row.lender || ""} title={row.lender} onChange={event => updateRow(row.id, {lender: event.target.value})} placeholder="금융사명"/></td>
                <td data-label="실행일" className="p-2"><input type="date" aria-label={`${index + 1}번째 채무 실행일`} className={fieldClass} value={row.executedAt || ""} onChange={event => updateRow(row.id, {executedAt: event.target.value})}/></td>
                <td data-label="잔액(천원)" className="p-2"><input aria-label={`${index + 1}번째 채무 잔액(천원)`} inputMode="decimal" className={fieldClass}
                  value={amountInputs[row.id] ?? formatDebtThousands(row.balance)} placeholder="0"
                  aria-invalid={amountInputs[row.id] !== undefined && parseDebtThousands(amountInputs[row.id]) === null}
                  onChange={event => changeBalance(row.id, event.target.value)} onBlur={() => formatBalance(row.id)}/></td>
                <td className="customer-debt-remove p-2 text-center"><button type="button" aria-label={`${index + 1}번째 채무 삭제`} onClick={() => removeRow(row.id)} className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"><Trash2 size={15}/></button></td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
          <span className="font-semibold text-slate-500">채무 리스트 합계 ({rows.length}건)</span>
          <strong className="tabular-nums text-slate-900">{invalidTotal ? "금액 범위 초과" : won(total)}</strong>
        </div>
        {(invalidBalance || invalidTotal) && <p role="alert" className="text-sm text-red-600">잔액은 0 이상의 숫자로 입력해주세요. 천원 단위 소수점 셋째 자리까지 입력할 수 있습니다.</p>}
      </fieldset>
      {error && <div role="alert" className="space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"><p>{error}</p>{conflict && <Button variant="secondary" onClick={reloadSaved}>저장된 내용 다시 불러오기</Button>}</div>}
      {message && <p role="status" className="text-sm text-emerald-700">{message}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
        <span className="text-xs text-slate-500">{dirty ? "저장하지 않은 변경사항이 있습니다." : ""}</span>
        <Button disabled={busy || invalidBalance || invalidTotal || !dirty} onClick={save}><Save size={14}/>{saving ? "저장 중…" : "채무현황 저장"}</Button>
      </div>
    </div>
  </Card>;
}
