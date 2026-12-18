create table if not exists public.iso_order_usage (
  order_id uuid primary key references public.orders(id) on delete cascade,
  conversations_used smallint not null default 0 check (conversations_used between 0 and 3),
  lease uuid, lease_until timestamptz, next_send timestamptz
);
create table if not exists public.iso_conversations (
  order_id uuid not null references public.orders(id) on delete cascade,
  id uuid not null, created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  messages jsonb not null default '[]',
  hidden_by_user boolean not null default false,
  portal text not null, order_state text not null, escalated_to_support boolean not null default false,
  primary key(order_id,id)
);
alter table public.iso_conversations enable row level security;
alter table public.iso_order_usage enable row level security;
revoke all on public.iso_conversations, public.iso_order_usage from public, anon, authenticated;
grant select,update on public.iso_conversations to service_role;

-- The lease spans the provider request. Only a completed pair consumes quota.
create or replace function public.iso_turn(p_order uuid,p_hash text,p_op text,p_id uuid,p_lease uuid,
  p_portal text,p_state text,p_question text,p_reply text,p_nonce uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  usage_row iso_order_usage%rowtype;
  chat iso_conversations%rowtype;
  history jsonb;
  pair jsonb;
begin
  perform 1 from orders where id=p_order and device_bind_token_hash=p_hash for share;
  if not found then return '{"status":"denied"}'; end if;
  insert into iso_order_usage(order_id) values(p_order) on conflict do nothing;
  select * into usage_row from iso_order_usage where order_id=p_order for update;
  if p_op='release' then
    update iso_order_usage set lease=null,lease_until=null where order_id=p_order and lease=p_lease;
    return '{"status":"ok"}';
  end if;
  if p_op='list' then
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'created',created_at,'messages',messages)
      order by updated_at desc),'[]') into history from iso_conversations
      where order_id=p_order and not hidden_by_user and updated_at>now()-interval '30 days';
    return jsonb_build_object('status','ok','chats',history,'available',usage_row.conversations_used<3);
  end if;
  select * into chat from iso_conversations where order_id=p_order and id=p_id;
  if chat.hidden_by_user or chat.updated_at<=now()-interval '30 days' then return '{"status":"denied"}'; end if;
  if p_op='hide' then
    if chat.id is null then return '{"status":"denied"}'; end if;
    update iso_conversations set hidden_by_user=true,messages='[]' where order_id=p_order and id=p_id;
    return '{"status":"ok"}';
  end if;
  if p_op='support' then
    if chat.id is null then
      -- A fallback before the first successful turn has no billable conversation.
      insert into iso_conversations(order_id,id,portal,order_state,hidden_by_user,escalated_to_support)
        values(p_order,p_order,p_portal,p_state,true,true)
        on conflict(order_id,id) do update set portal=p_portal,order_state=p_state,updated_at=now();
    else
      update iso_conversations set escalated_to_support=true,portal=p_portal,order_state=p_state
        where order_id=p_order and id=p_id;
    end if;
    return '{"status":"ok"}';
  end if;
  history:=coalesce(chat.messages,'[]');
  if history @> jsonb_build_array(jsonb_build_object('nonce',p_nonce)) then
    return jsonb_build_object('status','saved','messages',history);
  end if;
  if (chat.id is null and usage_row.conversations_used>=3) or jsonb_array_length(history)>=20 then
    return '{"status":"limit"}';
  end if;
  if history->-2->>'content'=p_question then return '{"status":"duplicate"}'; end if;
  if p_op in ('begin','quick') then
    if usage_row.lease_until>clock_timestamp() or usage_row.next_send>clock_timestamp() then return '{"status":"busy"}'; end if;
    update iso_order_usage set next_send=clock_timestamp()+interval '3 seconds' where order_id=p_order;
    if p_op='begin' then
      update iso_order_usage set lease=p_lease,lease_until=clock_timestamp()+interval '25 seconds' where order_id=p_order;
      return jsonb_build_object('status','ok','messages',history);
    end if;
  elsif p_op='finish' and usage_row.lease=p_lease and usage_row.lease_until>clock_timestamp() then
    update iso_order_usage set lease=null,lease_until=null where order_id=p_order;
  else return '{"status":"busy"}';
  end if;
  if chat.id is null then
    update iso_order_usage set conversations_used=conversations_used+1 where order_id=p_order and conversations_used<3;
    if not found then return '{"status":"limit"}'; end if;
  end if;
  pair:=jsonb_build_array(jsonb_build_object('role','user','content',p_question,'nonce',p_nonce),
    jsonb_build_object('role','assistant','content',p_reply));
  insert into iso_conversations(order_id,id,portal,order_state,messages)
    values(p_order,p_id,p_portal,p_state,history||pair)
    on conflict(order_id,id) do update set messages=excluded.messages,updated_at=now(),portal=p_portal,order_state=p_state;
  return jsonb_build_object('status','saved','messages',history||pair);
end $$;
revoke all on function public.iso_turn(uuid,text,text,uuid,uuid,text,text,text,text,uuid) from public,anon,authenticated;
grant execute on function public.iso_turn(uuid,text,text,uuid,uuid,text,text,text,text,uuid) to service_role;
