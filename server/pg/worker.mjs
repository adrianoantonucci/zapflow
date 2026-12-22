// Thread que fala com o PostgreSQL. O servidor fica parado (Atomics.wait) até ela responder,
// para o resto do código continuar síncrono como era com o node:sqlite.
// Uma conexão por schema, como era uma conexão por arquivo de unidade.
import { workerData } from 'node:worker_threads';
import pg from 'pg';
import { COMPAT_SQL } from './compat.mjs';

// COUNT e SUM chegam como texto no driver; o SQLite devolvia número.
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);

const { porta, sinal, url } = workerData;
const conexoes = new Map();
let compatPronto = false;

async function abrir(schema) {
  const atual = conexoes.get(schema);
  if (atual) return atual;
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => conexoes.delete(schema));
  await c.connect();
  await c.query("SET client_min_messages = error; SET TIME ZONE 'UTC'");
  if (!compatPronto) {
    await c.query('BEGIN; SELECT pg_advisory_xact_lock(727274)');
    await c.query(COMPAT_SQL);
    await c.query('COMMIT');
    compatPronto = true;
  }
  await c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  // compat antes do pg_catalog: date() e afins precisam valer no lugar dos originais.
  await c.query(`SET search_path = "${schema}", compat, pg_catalog`);
  await c.query(`CREATE OR REPLACE VIEW sqlite_master AS
    SELECT 'table'::text AS type, tablename::text AS name, tablename::text AS tbl_name, NULL::text AS sql
    FROM pg_catalog.pg_tables WHERE schemaname = current_schema()`);
  conexoes.set(schema, c);
  return c;
}

async function executar({ op, schema, texto, valores, emTransacao }) {
  if (op === 'derrubar') {
    for (const [nome, c] of conexoes) {
      if (!nome.startsWith(schema)) continue;
      await c.query(`ROLLBACK; DROP SCHEMA IF EXISTS "${nome}" CASCADE`);
      await c.end();
      conexoes.delete(nome);
    }
    return { rows: [], rowCount: 0 };
  }
  const c = await abrir(schema);
  // No SQLite um comando com erro não estraga a transação; no Postgres estraga. O savepoint devolve isso.
  if (emTransacao) await c.query('SAVEPOINT zf_cmd');
  try {
    const r = await c.query(texto, valores?.length ? valores : undefined);
    if (emTransacao) await c.query('RELEASE SAVEPOINT zf_cmd');
    return { rows: r.rows || [], rowCount: r.rowCount || 0 };
  } catch (err) {
    if (emTransacao) await c.query('ROLLBACK TO SAVEPOINT zf_cmd');
    throw err;
  }
}

porta.on('message', async (pedido) => {
  let resposta;
  try {
    resposta = { ok: true, ...(await executar(pedido)) };
  } catch (err) {
    resposta = { ok: false, erro: { message: err.message, code: err.code, detail: err.detail } };
  }
  porta.postMessage(resposta);
  Atomics.store(sinal, 0, 1);
  Atomics.notify(sinal, 0);
});
