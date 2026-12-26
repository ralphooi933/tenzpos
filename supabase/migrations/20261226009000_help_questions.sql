-- The help centre's learning loop: questions it could not answer, so the operator can write better answers.
--
-- Nothing personal and nothing about who asked is kept: no shop, no user, only the words and how often. The app takes
-- names, numbers and addresses out before sending; the function below takes numbers, emails and links out again. No API
-- role can read or write the table, so no shop sees another's. The operator reads it in the SQL editor:
--
--   select asked, question, first_day, last_day from app.help_questions order by asked desc, last_day desc limit 100;
--   delete from app.help_questions where question = '...';   -- once an answer has been written
--
-- Bounded: 160 characters a question, 10 a day from one shop, 500 a day from everyone, 2000 different questions kept.
create table app.help_questions (
  question text primary key check (char_length(question) between 1 and 160),
  asked integer not null default 1 check (asked > 0),
  first_day date not null default current_date,
  last_day date not null default current_date
);
alter table app.help_questions enable row level security;
revoke all on app.help_questions from public, anon, authenticated, service_role;

-- p: {"question": text}. Answers false when nothing was kept: not a hosted shop, over a limit, or nothing left to keep.
create function public.help_question(p jsonb) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_json_checked boolean := app.check_json(p, 4096);
  v_shop uuid := app.active_shop_id();
  q text;
begin
  -- A kitchen display and a person with no shop have no active shop.
  if v_shop is null then
    return false;
  end if;
  if (select c.billing_mode from app.deployment_config c) = 'selfhost'
     or exists (select 1 from shops s where s.id = v_shop and s.plan = 'selfhost') then
    return false;
  end if;
  q := lower(left(coalesce(p->>'question', ''), 1000));
  q := regexp_replace(q, '\S*@\S*|(https?://|www\.)\S+', ' _ ', 'g');
  q := regexp_replace(q, '\S*[0-9]\S*', ' _ ', 'g');
  q := btrim(regexp_replace(regexp_replace(q, '[[:cntrl:][:space:]]+', ' ', 'g'), '(_ )+_', '_', 'g'));
  q := btrim(left(q, 160));
  if q !~ '[^_ [:punct:]]' then
    return false;
  end if;
  if not app.rate_hit('help:shop:' || v_shop::text, 10, 86400) or not app.rate_hit('help:all', 500, 86400) then
    return false;
  end if;
  update app.help_questions set asked = least(asked + 1, 1000000), last_day = current_date where question = q;
  if found then
    return true;
  end if;
  if (select count(*) from app.help_questions) >= 2000 then
    -- Room is made from questions asked once, long ago. A full table of newer ones takes no more.
    delete from app.help_questions where asked = 1 and last_day < current_date - 90;
    if (select count(*) from app.help_questions) >= 2000 then
      return false;
    end if;
  end if;
  insert into app.help_questions (question) values (q) on conflict (question) do nothing;
  return true;
end
$$;
revoke all on function public.help_question(jsonb) from public, anon, authenticated;
grant execute on function public.help_question(jsonb) to authenticated;
