// Fotografa um schema do PostgreSQL num arquivo SQLite: é o formato da exportação de unidade
// e o que o motor de documentos em Python sabe ler.
import { DatabaseSync } from 'node:sqlite';

const TIPOS = { numeric: 'NUMERIC', bigint: 'NUMERIC', integer: 'NUMERIC', 'double precision': 'REAL', bytea: 'BLOB' };
const aspas = (n) => `"${String(n).replace(/"/g, '""')}"`;

/** 'novo'::text → 'novo'. Padrões que dependem de sequência ou função ficam de fora. */
function padrao(v) {
  const m = /^('(?:''|[^'])*'|-?\d+(?:\.\d+)?)(::[a-z ]+)?$/.exec(v || '');
  return m ? ` DEFAULT ${m[1]}` : '';
}

/**
 * @param {import('./database.mjs').PgDatabaseSync} origem
 * @param {Record<string, [string, unknown] | null>} [somente] tabelas a copiar; [coluna, valor] limita as linhas
 */
export function copiarParaSqlite(origem, arquivo, somente) {
  const colunas = origem.prepare(`SELECT table_name AS tabela, column_name AS coluna, data_type AS tipo, is_nullable AS nulo, column_default AS padrao
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name <> 'sqlite_master' AND column_name <> 'rowid'
    ORDER BY table_name, ordinal_position`).all();
  const chaves = origem.prepare(`SELECT c.relname AS tabela, i.indisprimary AS primaria, array_agg(a.attname::text ORDER BY k.n) AS colunas
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid, unnest(i.indkey) WITH ORDINALITY k(attnum, n), pg_attribute a
    WHERE c.relnamespace = current_schema()::regnamespace AND i.indisunique AND i.indpred IS NULL AND a.attrelid = c.oid AND a.attnum = k.attnum
    GROUP BY c.relname, i.indexrelid, i.indisprimary`).all();
  const tabelas = new Map();
  for (const c of colunas) {
    if (somente && !(c.tabela in somente)) continue;
    if (!tabelas.has(c.tabela)) tabelas.set(c.tabela, []);
    tabelas.get(c.tabela).push(c);
  }
  const destino = new DatabaseSync(arquivo);
  try {
    destino.exec('PRAGMA foreign_keys = OFF; BEGIN');
    for (const [tabela, cols] of tabelas) {
      const defs = cols.map((c) => `${aspas(c.coluna)} ${TIPOS[c.tipo] || 'TEXT'}${c.nulo === 'NO' ? ' NOT NULL' : ''}${padrao(c.padrao)}`);
      for (const k of chaves.filter((x) => x.tabela === tabela)) {
        if (k.colunas.includes('rowid')) continue;
        defs.push(`${k.primaria ? 'PRIMARY KEY' : 'UNIQUE'} (${k.colunas.map(aspas).join(', ')})`);
      }
      destino.exec(`CREATE TABLE ${aspas(tabela)} (${defs.join(', ')})`);
      const nomes = cols.map((c) => c.coluna);
      const inserir = destino.prepare(`INSERT INTO ${aspas(tabela)} (${nomes.map(aspas).join(', ')}) VALUES (${nomes.map(() => '?').join(', ')})`);
      const filtro = somente?.[tabela];
      const busca = origem.prepare(`SELECT * FROM ${aspas(tabela)}${filtro ? ` WHERE ${aspas(filtro[0])} = ?` : ''} ORDER BY rowid`);
      for (const linha of busca.all(...(filtro ? [filtro[1]] : []))) inserir.run(...nomes.map((n) => linha[n] ?? null));
    }
    destino.exec('COMMIT');
  } finally {
    destino.close();
  }
}
