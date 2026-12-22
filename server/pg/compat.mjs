// Funções do SQLite que o código usa, recriadas no PostgreSQL (schema compat).
export const COMPAT_SQL = `
CREATE SCHEMA IF NOT EXISTS compat;

CREATE OR REPLACE FUNCTION compat.recusar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '%', TG_ARGV[0]; END $$;

CREATE OR REPLACE FUNCTION compat.momento(v text) RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF v = 'now' THEN RETURN now(); END IF;
  RETURN v::timestamptz;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION compat.julianday(v text) RETURNS double precision LANGUAGE sql STABLE AS
$$ SELECT extract(epoch FROM compat.momento(v))::double precision / 86400.0 + 2440587.5 $$;

CREATE OR REPLACE FUNCTION compat.date(v text) RETURNS text LANGUAGE sql STABLE AS
$$ SELECT to_char(compat.momento(v) AT TIME ZONE 'UTC', 'YYYY-MM-DD') $$;

CREATE OR REPLACE FUNCTION compat.datetime(v text) RETURNS text LANGUAGE sql STABLE AS
$$ SELECT to_char(compat.momento(v) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') $$;

CREATE OR REPLACE FUNCTION compat.strftime(f text, v text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN f = '%s' THEN floor(extract(epoch FROM compat.momento(v)))::bigint::text
  ELSE to_char(compat.momento(v) AT TIME ZONE 'UTC',
    replace(replace(replace(replace(replace(replace(replace(f, 'T', '"T"'), '%Y', 'YYYY'), '%m', 'MM'), '%d', 'DD'), '%H', 'HH24'), '%M', 'MI'), '%S', 'SS'))
  END $$;

CREATE OR REPLACE FUNCTION compat.epoch(v text) RETURNS bigint LANGUAGE sql STABLE AS
$$ SELECT floor(extract(epoch FROM compat.momento(v)))::bigint $$;

CREATE OR REPLACE FUNCTION compat.limite(n bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN n < 0 THEN NULL ELSE n END $$;

CREATE OR REPLACE FUNCTION compat.pragma_table_info(tabela text)
RETURNS TABLE (cid int, name text, type text, "notnull" int, dflt_value text) LANGUAGE sql STABLE AS $$
  SELECT ordinal_position::int - 1, column_name::text, upper(data_type::text), (is_nullable = 'NO')::int, column_default::text
  FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = tabela AND column_name <> 'rowid'
  ORDER BY ordinal_position
$$;

CREATE OR REPLACE FUNCTION compat.date(v text, ajuste text) RETURNS text LANGUAGE sql STABLE AS
$$ SELECT to_char((compat.momento(v) + ajuste::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD') $$;

CREATE OR REPLACE FUNCTION compat.datetime(v text, ajuste text) RETURNS text LANGUAGE sql STABLE AS
$$ SELECT to_char((compat.momento(v) + ajuste::interval) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') $$;

-- No SQLite, tamanho negativo pega o que vem antes da posição; no Postgres é erro.
CREATE OR REPLACE FUNCTION compat.substr(t text, ini integer, tam integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN tam >= 0 THEN pg_catalog.substr(t, ini, tam)
  ELSE pg_catalog.substr(t, greatest(ini + tam, 1), greatest(least(-tam, ini - 1), 0)) END $$;

CREATE OR REPLACE FUNCTION compat.instr(t text, s text) RETURNS integer LANGUAGE sql IMMUTABLE AS
$$ SELECT strpos(t, s) $$;

CREATE OR REPLACE FUNCTION compat.ifnull(a anycompatible, b anycompatible) RETURNS anycompatible LANGUAGE sql IMMUTABLE AS
$$ SELECT coalesce(a, b) $$;

CREATE OR REPLACE FUNCTION compat.json_extract(j text, caminho text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT j::jsonb #>> string_to_array(regexp_replace(caminho, '^\\$\\.?', ''), '.') $$;

CREATE OR REPLACE FUNCTION compat.soma_bool(a bigint, b boolean) RETURNS bigint LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN b IS NULL THEN a ELSE coalesce(a, 0) + b::int END $$;
CREATE OR REPLACE AGGREGATE compat.sum(boolean) (SFUNC = compat.soma_bool, STYPE = bigint);

CREATE OR REPLACE FUNCTION compat.junta(a text, b text, sep text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT CASE WHEN b IS NULL THEN a WHEN a IS NULL THEN b ELSE a || sep || b END $$;
CREATE OR REPLACE FUNCTION compat.junta(a text, b text) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT compat.junta(a, b, ',') $$;
CREATE OR REPLACE AGGREGATE compat.group_concat(text) (SFUNC = compat.junta, STYPE = text);
CREATE OR REPLACE AGGREGATE compat.group_concat(text, text) (SFUNC = compat.junta, STYPE = text);
`;
