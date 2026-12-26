-- More characters that show nothing or turn the reading direction: soft hyphen, combining grapheme joiner, Arabic letter
-- mark, Hangul and Khmer fillers, Mongolian selectors, word joiner and invisible operators, the deprecated format
-- characters, interlinear marks and the tag characters.
create or replace function app.plain_text(p text) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select btrim(regexp_replace(
    regexp_replace(coalesce(p, ''),
      U&'[\0001-\001F\007F-\009F\00AD\034F\061C\115F\1160\17B4\17B5\180B-\180F\200B-\200F\2028-\202E\2060-\206F\3164\FEFF\FFA0\FFF9-\FFFB\+0E0000-\+0E007F]',
      ' ', 'g'),
    ' {2,}', ' ', 'g'))
$$;
