-- claim_first_owner keeps the two approval-proof fields next to the PIN's hash: without them the first owner of a shop has no
-- approval key and every refund or void they approve is refused ("approval proof invalid"). app.staff_proof_key then stores
-- the key where only the server reads it, as for every other PIN.
select app.patch_function_text('public.claim_first_owner(text,text,jsonb)'::regprocedure,
$f$    jsonb_build_object(
      'saltB64', p_pin -> 'saltB64', 'hashB64', p_pin -> 'hashB64', 'iterations', p_pin -> 'iterations'
    ),$f$,
$f$    jsonb_strip_nulls(jsonb_build_object(
      'saltB64', p_pin -> 'saltB64', 'hashB64', p_pin -> 'hashB64', 'iterations', p_pin -> 'iterations',
      'proofSaltB64', p_pin -> 'proofSaltB64', 'proofKeyB64', p_pin -> 'proofKeyB64'
    )),$f$);
