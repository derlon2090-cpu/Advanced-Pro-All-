begin;
-- Narrow only the verified early-arrival bound. Preserve the longer collision
-- checks, the proof requirements and the one-use constraints of the live gate.
do $patch$
declare
  def text:=pg_get_functiondef('public.verified_otp_grace(uuid,uuid,timestamptz,timestamptz,jsonb)'::regprocedure);
  previous text:='p_arrived>=p_start-interval ''25 seconds''';
  target text:='p_arrived>=p_start-interval ''20 seconds''';
begin
  if strpos(def,'verified_session_proof')=0 or strpos(def,'i.session_proof_hash=v.session_proof_hash')=0 or
     strpos(def,'other.order_id<>p_order')=0 then
    raise exception 'Missing verification guards';
  end if;
  if strpos(def,previous)>0 then
    execute replace(def,previous,target);
  elsif strpos(def,target)=0 then
    raise exception 'Unrecognized verified arrival predicate';
  end if;
end $patch$;
commit;
