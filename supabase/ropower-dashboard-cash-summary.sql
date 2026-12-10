-- Daily dashboard aggregates only. Raw settlement permissions, customer data,
-- cash receipts and refunds retain their current RLS, grants and contents.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE OR REPLACE FUNCTION public.get_dashboard_cash_summary()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=''
AS $function$
DECLARE actor uuid:=auth.uid();actor_role text;actor_name text;summary jsonb;
BEGIN
  SELECT p.role,btrim(coalesce(p.name,'')) INTO actor_role,actor_name
  FROM public.profiles p
  WHERE p.id=actor AND p.is_active AND p.role IN ('ADMIN','STAFF');
  IF actor IS NULL OR NOT FOUND THEN
    RAISE EXCEPTION '활성 직원 또는 최종관리자 로그인이 필요합니다.' USING ERRCODE='42501';
  END IF;

  WITH cash AS (
    SELECT s.payment_date AS paid_date,coalesce(s.amount,0)::numeric AS amount,s.customer_id
    FROM public.settlement_entries s
    WHERE s.deleted_at IS NULL AND coalesce(s.user_deleted,false)=false AND s.payment_date IS NOT NULL
    UNION ALL
    SELECT r.refund_date AS paid_date,-coalesce(r.amount,0)::numeric AS amount,r.customer_id
    FROM public.recovery_refunds r
    WHERE r.cancelled_at IS NULL AND coalesce(r.settlement_hidden,false)=false AND r.refund_date IS NOT NULL
  ), scoped AS (
    SELECT cash.*,
      (actor_role='ADMIN' OR (actor_name<>'' AND EXISTS(
        SELECT 1 FROM public.customers c
        WHERE c.id=cash.customer_id AND c.deleted_at IS NULL
          AND btrim(coalesce(nullif(c.sales_manager,''),nullif(c.manager,''),'신홍규'))=actor_name
      ))) AS is_assigned
    FROM cash
  ), company_daily AS (
    SELECT paid_date,
      coalesce(sum(amount) FILTER(WHERE amount>0),0) AS inflow,
      coalesce(sum(-amount) FILTER(WHERE amount<0),0) AS outflow,
      coalesce(sum(amount),0) AS net
    FROM scoped GROUP BY paid_date
  ), assigned_daily AS (
    SELECT paid_date,
      coalesce(sum(amount) FILTER(WHERE amount>0),0) AS inflow,
      coalesce(sum(-amount) FILTER(WHERE amount<0),0) AS outflow,
      coalesce(sum(amount),0) AS net
    FROM scoped WHERE is_assigned GROUP BY paid_date
  )
  SELECT jsonb_build_object(
    'company',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'paidDate',to_char(paid_date,'YYYY-MM-DD'),'inflow',inflow,'outflow',outflow,'net',net
    ) ORDER BY paid_date) FROM company_daily),'[]'::jsonb),
    'assigned',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'paidDate',to_char(paid_date,'YYYY-MM-DD'),'inflow',inflow,'outflow',outflow,'net',net
    ) ORDER BY paid_date) FROM assigned_daily),'[]'::jsonb)
  ) INTO summary;
  RETURN summary;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_dashboard_cash_summary() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_cash_summary() TO authenticated;
COMMENT ON FUNCTION public.get_dashboard_cash_summary() IS
  'Active ADMIN/STAFF dashboard daily inflow/outflow/net only. Company cards remain global; STAFF assigned totals use live customer sales-manager matching. No raw ledger rows or customer identifiers are returned.';
NOTIFY pgrst,'reload schema';
COMMIT;
