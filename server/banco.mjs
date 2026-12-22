// Onde os dados ficam. Com DATABASE_URL: PostgreSQL, um schema por unidade.
// Sem ela: SQLite, um arquivo por unidade (só enquanto durar a migração).
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PgDatabaseSync } from './pg/database.mjs';

const URL_DO_BANCO = process.env.DATABASE_URL || '';
export const USA_POSTGRES = Boolean(URL_DO_BANCO);

// Nos testes cada processo usa schemas só dele e apaga tudo ao sair.
const DE_TESTE = process.env.NODE_ENV === 'test' && process.env.ZAPFLOW_TEST_MEMORY === '1';
const PREFIXO = DE_TESTE ? `t${process.pid}_${crypto.randomBytes(3).toString('hex')}_` : '';
if (USA_POSTGRES && DE_TESTE) process.on('exit', () => new PgDatabaseSync(URL_DO_BANCO, PREFIXO).derrubar());

/** @param {string} schema nome no PostgreSQL  @param {string} arquivo caminho no SQLite */
export function abrirBanco(schema, arquivo) {
  if (!USA_POSTGRES) return new DatabaseSync(arquivo);
  return new PgDatabaseSync(URL_DO_BANCO, `${PREFIXO}${schema}`.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
}
