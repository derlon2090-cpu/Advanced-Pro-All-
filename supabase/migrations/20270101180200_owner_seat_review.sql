begin;
-- Only the authenticated owner endpoint calls this review routine.
-- Approval records the decision. Issuing an attempt is a separate, audited action.
revoke all on function public.resolve_otp_reset_request(uuid,boolean,text) from public, anon, authenticated;
grant execute on function public.resolve_otp_reset_request(uuid,boolean,text) to service_role;
commit;
