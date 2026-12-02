begin;
alter table public.checkouts add column payment_method_revision integer not null default 0 check (payment_method_revision >= 0);

create function public.correct_payment_method(p_id uuid, p_actor uuid, p_method text, p_expected_revision integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c public.checkouts;
begin
  perform private.assert_staff(p_actor);
  if p_method is null or p_method not in ('card','cash','transfer','other') then
    raise exception '결제 방식을 선택해주세요.';
  end if;
  select * into strict c from public.checkouts where id=p_id for update;
  if c.status <> 'paid' then raise exception '결제 완료 주문만 결제 방식을 수정할 수 있습니다.'; end if;
  if p_expected_revision is null or c.payment_method_revision <> p_expected_revision then
    raise exception '결제 방식이 변경되었습니다. 창을 닫고 목록을 새로고침한 뒤 다시 열어주세요.';
  end if;
  if c.payment_method is distinct from p_method then
    update public.checkouts set payment_method=p_method, payment_method_revision=payment_method_revision+1 where id=p_id;
    insert into public.staff_events(actor,action,target_id,details)
      values(p_actor,'payment_method_correction',p_id,jsonb_build_object('before',c.payment_method,'after',p_method,'revision',c.payment_method_revision+1));
  end if;
  return (select jsonb_build_object('payment_method',payment_method,'payment_method_revision',payment_method_revision) from public.checkouts where id=p_id);
end $$;
revoke all on function public.correct_payment_method(uuid,uuid,text,integer) from public,anon,authenticated;
grant execute on function public.correct_payment_method(uuid,uuid,text,integer) to service_role;
commit;
