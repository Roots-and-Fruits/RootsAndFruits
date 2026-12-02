begin;
-- Request history is for retry protection only; orders remain independently editable.
create unique index staff_events_bulk_payment_request on public.staff_events(target_id) where action='bulk_payment';

create function public.pay_checkouts(p_request uuid,p_ids uuid[],p_method text,p_total bigint,p_actor uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare ids uuid[]; previous jsonb; result jsonb; target uuid; amount bigint;
begin
  perform private.assert_staff(p_actor);
  if p_request is null or cardinality(p_ids) is null or cardinality(p_ids) not between 1 and 1000
     or cardinality(p_ids)<>(select count(distinct id) from unnest(p_ids) id) then
    raise exception '결제할 주문을 확인해주세요.';
  end if;
  if p_method is null or p_method not in ('card','cash','transfer','other') then raise exception '결제 방식을 선택해주세요.'; end if;
  select array_agg(id order by id) into ids from unnest(p_ids) id;
  perform pg_advisory_xact_lock(hashtextextended('bulk-payment:'||p_request::text,0));
  select details into previous from public.staff_events where action='bulk_payment' and target_id=p_request;
  if found then
    if previous->'ids' is distinct from to_jsonb(ids) or previous->>'method' is distinct from p_method
      or (previous->>'total')::bigint is distinct from p_total then raise exception '결제 요청 내용이 변경되었습니다.'; end if;
    return previous;
  end if;
  perform 1 from public.checkouts where id=any(ids) order by id for update;
  if (select count(*) from public.checkouts where id=any(ids) and status='pending')<>cardinality(ids) then
    raise exception '선택한 주문 중 결제 대기가 아닌 주문이 있습니다. 결제 내역을 확인하고 다시 선택해주세요.';
  end if;
  select sum(total) into amount from public.checkouts where id=any(ids);
  if p_total is null or amount is distinct from p_total or amount>9007199254740991 then
    raise exception '합산 결제금액이 변경되었습니다. 주문을 다시 조회해주세요.';
  end if;
  foreach target in array ids loop
    perform public.change_checkout(target,'pay',p_actor,p_method);
  end loop;
  select jsonb_build_object('ids',to_jsonb(ids),'method',p_method,'total',amount,'orders',
    jsonb_agg(jsonb_build_object('id',id,'order_number',order_number) order by order_number)) into result
    from public.checkouts where id=any(ids);
  insert into public.staff_events(actor,action,target_id,details) values(p_actor,'bulk_payment',p_request,result);
  return result;
end $$;

create function public.manage_pos_receipts(p_ids uuid[],p_actor uuid,p_number integer default null,p_expected jsonb default null,p_allow_duplicate boolean default false)
returns jsonb language plpgsql security definer set search_path='' as $$
declare day date; current_numbers jsonb; duplicates jsonb;
begin
  perform private.assert_staff(p_actor);
  if cardinality(p_ids) is null or cardinality(p_ids) not between 1 and 1000
     or cardinality(p_ids)<>(select count(distinct id) from unnest(p_ids) id) then raise exception '영수증번호를 적용할 주문을 확인해주세요.'; end if;
  perform 1 from public.checkouts where id=any(p_ids) order by id for update;
  if (select count(*) from public.checkouts where id=any(p_ids) and paid_at is not null)<>cardinality(p_ids) then
    raise exception '결제 완료 후 영수증번호를 입력해주세요.';
  end if;
  if (select count(distinct (paid_at at time zone 'Asia/Seoul')::date) from public.checkouts where id=any(p_ids))<>1 then
    raise exception '결제일이 다른 주문은 영수증번호를 각각 입력해주세요.';
  end if;
  select (paid_at at time zone 'Asia/Seoul')::date into day from public.checkouts where id=any(p_ids) limit 1;
  perform pg_advisory_xact_lock(hashtextextended('pos-receipt:'||day::text,0));
  select jsonb_object_agg(c.id::text,r.receipt_number) into current_numbers
    from public.checkouts c left join public.pos_receipts r on r.checkout_id=c.id where c.id=any(p_ids);
  if p_number is null then return jsonb_build_object('date',day,'number',(select case when count(distinct value)=1 then min(value::text)::jsonb else 'null'::jsonb end from jsonb_each(current_numbers)),'expected',current_numbers); end if;
  if p_number<1 then raise exception '영수증번호는 1 이상이어야 합니다.'; end if;
  if exists(select 1 from public.checkouts where id=any(p_ids) and status<>'paid') then raise exception '결제 완료 주문만 영수증번호를 변경할 수 있습니다.'; end if;
  -- An acknowledged retry may arrive after every receipt was saved successfully.
  if not exists(select 1 from jsonb_each(current_numbers) n where n.value is distinct from to_jsonb(p_number)) then
    return jsonb_build_object('saved',true,'date',day,'number',p_number);
  end if;
  if current_numbers is distinct from p_expected then raise exception '다른 관리자가 영수증번호를 변경했습니다. 창을 닫고 주문별 번호를 확인해주세요.'; end if;
  select coalesce(jsonb_agg(c.order_number order by c.order_number),'[]'::jsonb) into duplicates
    from public.pos_receipts r join public.checkouts c on c.id=r.checkout_id
    where r.receipt_date=day and r.receipt_number=p_number and not(c.id=any(p_ids));
  if jsonb_array_length(duplicates)>0 and not coalesce(p_allow_duplicate,false) then
    return jsonb_build_object('saved',false,'duplicates',duplicates);
  end if;
  insert into public.pos_receipts(checkout_id,receipt_date,receipt_number,updated_by)
    select id,day,p_number,p_actor from public.checkouts where id=any(p_ids)
    on conflict(checkout_id) do update set receipt_number=excluded.receipt_number,updated_by=p_actor,updated_at=now();
  insert into public.staff_events(actor,action,target_id,details)
    select p_actor,'pos_receipt',id,jsonb_build_object('number',p_number) from public.checkouts where id=any(p_ids);
  return jsonb_build_object('saved',true,'date',day,'number',p_number);
end $$;
revoke all on function public.pay_checkouts(uuid,uuid[],text,bigint,uuid),public.manage_pos_receipts(uuid[],uuid,integer,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.pay_checkouts(uuid,uuid[],text,bigint,uuid),public.manage_pos_receipts(uuid[],uuid,integer,jsonb,boolean) to service_role;
commit;
