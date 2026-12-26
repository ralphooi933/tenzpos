-- A tablet never receives a member's phone hash, the shop's phone salt, or a full phone number.
--
-- Malaysian mobile numbers are few enough that salted SHA-256 can be reversed by trying every number, so handing a tablet the
-- hashes (and the salt that makes them checkable) is handing it every member's number. The hash and the salt stay on the server
-- (members.phone_hash keeps the unique index; app.phone_hash is still how the server finds a duplicate).
--
-- What a counter gets of a member: id, name, masked phone (012-***-6789), tier, balances, active. It finds a member offline by
-- name or the last 4 digits; a full number is looked up with member_lookup(), online only. A member quick-added offline is
-- merged by the server at sync (sync_push_member answers 'conflict' with the existing member's id and the tablet remaps).

-- sync_pull: the member projection loses phone_hash, and loyalty_settings is sent without phone_salt.
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
$find$''phone_mask'', t.phone_mask, ''phone_hash'', t.phone_hash, ''tier_id''$find$,
$repl$''phone_mask'', t.phone_mask, ''tier_id''$repl$);
select app.patch_function_text('public.sync_pull(bigint,integer)'::regprocedure,
$find$ else 'to_jsonb(t) - ''shop_id''' end, r.table_name)$find$,
$repl$ when r.table_name = 'loyalty_settings' then 'to_jsonb(t) - ''shop_id'' - ''phone_salt''' else 'to_jsonb(t) - ''shop_id''' end, r.table_name)$repl$);

-- member_lookup answers with what sync_pull would send.
select app.patch_function_text('public.member_lookup(text)'::regprocedure,
$find$'phone_mask', m.phone_mask, 'phone_hash', m.phone_hash,$find$,
$repl$'phone_mask', m.phone_mask, /* no phone hash */$repl$);

select app.apply_permission_gates();
