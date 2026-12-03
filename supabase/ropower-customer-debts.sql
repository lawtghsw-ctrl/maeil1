-- Customer debt descriptions are a separate collection. This migration does
-- not import, backfill, update or delete any existing customer/financial row.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION public.customer_debt_rows_valid(p_rows jsonb)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path=''
AS $function$
DECLARE item jsonb;field_name text;value numeric;date_value text;balance_total numeric:=0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows)<>'array' THEN RETURN false;END IF;
  FOR item IN SELECT entry.value FROM jsonb_array_elements(p_rows) AS entry(value) LOOP
    IF jsonb_typeof(item)<>'object'
      OR jsonb_typeof(item->'id') IS DISTINCT FROM 'string'
      OR nullif(btrim(item->>'id'),'') IS NULL
      OR jsonb_typeof(item->'kind1') IS DISTINCT FROM 'string'
      OR item->>'kind1' NOT IN ('신용','담보','개인','보증','기타')
      OR jsonb_typeof(item->'balance') IS DISTINCT FROM 'number'
    THEN RETURN false;END IF;
    value:=(item->>'balance')::numeric;
    IF value<0 OR value<>trunc(value) OR value>9007199254740991 THEN RETURN false;END IF;
    -- The UI totals these won balances as JavaScript numbers. Individually
    -- safe rows must also have a safe aggregate to avoid a rounded total.
    balance_total:=balance_total+value;
    IF balance_total>9007199254740991 THEN RETURN false;END IF;
    FOREACH field_name IN ARRAY ARRAY['kind2','lender','executedAt','note','sourceFileName'] LOOP
      IF item ? field_name AND jsonb_typeof(item->field_name) IS DISTINCT FROM 'string' THEN RETURN false;END IF;
    END LOOP;
    date_value:=coalesce(item->>'executedAt','');
    IF date_value<>'' THEN
      IF date_value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN RETURN false;END IF;
      BEGIN
        PERFORM date_value::date;
      EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN false;
      END;
    END IF;
    FOREACH field_name IN ARRAY ARRAY['originalAmount','monthlyPayment','securedAmount','interestRate'] LOOP
      IF item ? field_name THEN
        IF jsonb_typeof(item->field_name) IS DISTINCT FROM 'number' THEN RETURN false;END IF;
        value:=(item->>field_name)::numeric;
        IF value<0 OR value>9007199254740991 OR (field_name<>'interestRate' AND value<>trunc(value)) THEN RETURN false;END IF;
      END IF;
    END LOOP;
    IF item ? 'source' AND (jsonb_typeof(item->'source') IS DISTINCT FROM 'string' OR item->>'source' NOT IN ('manual','file')) THEN RETURN false;END IF;
  END LOOP;
  IF (SELECT count(*)<>count(DISTINCT entry->>'id') FROM jsonb_array_elements(p_rows) entry) THEN RETURN false;END IF;
  RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.customer_debt_rows_valid(jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.customer_debt_rows_valid(jsonb) TO authenticated,service_role;

CREATE TABLE public.customer_debt_sheets(
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id),
  rows jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(public.customer_debt_rows_valid(rows)),
  version integer NOT NULL DEFAULT 1 CHECK(version>0)
);
ALTER TABLE public.customer_debt_sheets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_debt_sheets FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.customer_debt_sheets TO authenticated;
GRANT INSERT(customer_id,rows,version) ON public.customer_debt_sheets TO authenticated;
GRANT UPDATE(rows,version) ON public.customer_debt_sheets TO authenticated;
GRANT ALL ON public.customer_debt_sheets TO service_role;

-- This project's public.is_app_user() does not exist. Use the corresponding
-- active ADMIN/STAFF profile predicate inline without changing existing RBAC.
CREATE POLICY customer_debt_sheets_select ON public.customer_debt_sheets
FOR SELECT TO authenticated
USING(
  EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid()) AND p.role IN ('ADMIN','STAFF') AND p.is_active)
  AND EXISTS(SELECT 1 FROM public.customers c WHERE c.id=customer_id AND c.deleted_at IS NULL)
);
CREATE POLICY customer_debt_sheets_insert ON public.customer_debt_sheets
FOR INSERT TO authenticated
WITH CHECK(
  EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid()) AND p.role IN ('ADMIN','STAFF') AND p.is_active)
  AND EXISTS(SELECT 1 FROM public.customers c WHERE c.id=customer_id AND c.deleted_at IS NULL)
);
CREATE POLICY customer_debt_sheets_update ON public.customer_debt_sheets
FOR UPDATE TO authenticated
USING(
  EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid()) AND p.role IN ('ADMIN','STAFF') AND p.is_active)
  AND EXISTS(SELECT 1 FROM public.customers c WHERE c.id=customer_id AND c.deleted_at IS NULL)
)
WITH CHECK(
  EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid()) AND p.role IN ('ADMIN','STAFF') AND p.is_active)
  AND EXISTS(SELECT 1 FROM public.customers c WHERE c.id=customer_id AND c.deleted_at IS NULL)
);

CREATE OR REPLACE FUNCTION public.save_customer_debts(p_customer_id uuid,p_rows jsonb,p_expected_version integer)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=''
AS $function$
DECLARE saved public.customer_debt_sheets%ROWTYPE;actor uuid:=auth.uid();
BEGIN
  IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=actor AND p.role IN ('ADMIN','STAFF') AND p.is_active) THEN
    RAISE EXCEPTION '활성 직원 또는 최종관리자 로그인이 필요합니다.' USING ERRCODE='42501';
  END IF;
  IF p_customer_id IS NULL OR p_expected_version IS NULL OR p_expected_version<0 THEN
    RAISE EXCEPTION '고객 또는 채무현황 버전 정보를 확인해주세요.' USING ERRCODE='22023';
  END IF;
  IF NOT public.customer_debt_rows_valid(p_rows) THEN
    RAISE EXCEPTION '채무현황의 항목 ID·구분·날짜·금액을 확인해주세요. 금액은 0 이상의 안전한 정수여야 합니다.' USING ERRCODE='23514';
  END IF;
  -- Lock the existing parent, including on the first save when no sheet exists.
  -- This serializes first inserts and cannot fire customer update triggers.
  PERFORM c.id FROM public.customers c WHERE c.id=p_customer_id AND c.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION '삭제되었거나 접근할 수 없는 고객입니다.' USING ERRCODE='P0002';
  END IF;
  SELECT * INTO saved FROM public.customer_debt_sheets s WHERE s.customer_id=p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    IF p_expected_version<>0 THEN
      RAISE EXCEPTION '다른 화면에서 채무현황이 변경되었습니다. 새로 불러온 뒤 다시 저장해주세요.' USING ERRCODE='40001';
    END IF;
    INSERT INTO public.customer_debt_sheets(customer_id,rows,version) VALUES(p_customer_id,p_rows,1) RETURNING * INTO saved;
  ELSIF saved.version=p_expected_version THEN
    IF saved.version=2147483647 THEN
      RAISE EXCEPTION '채무현황 버전 범위를 초과했습니다.' USING ERRCODE='22003';
    END IF;
    UPDATE public.customer_debt_sheets SET rows=p_rows,version=saved.version+1 WHERE customer_id=p_customer_id RETURNING * INTO saved;
  ELSIF saved.version::bigint=p_expected_version::bigint+1 AND saved.rows=p_rows THEN
    -- The original write committed, but its response was lost. ACK the same
    -- exact collection once without a second version increment or row insert.
    RETURN jsonb_build_object('rows',saved.rows,'version',saved.version);
  ELSE
    RAISE EXCEPTION '다른 화면에서 채무현황이 변경되었습니다. 새로 불러온 뒤 다시 저장해주세요.' USING ERRCODE='40001';
  END IF;
  RETURN jsonb_build_object('rows',saved.rows,'version',saved.version);
END;
$function$;
REVOKE ALL ON FUNCTION public.save_customer_debts(uuid,jsonb,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.save_customer_debts(uuid,jsonb,integer) TO authenticated;
COMMENT ON TABLE public.customer_debt_sheets IS 'Independent customer debt descriptions. No automatic linkage to legal fees, repayment schedules, recoveries, lenders or settlement ledgers.';
NOTIFY pgrst,'reload schema';
COMMIT;
