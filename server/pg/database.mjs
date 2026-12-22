// PostgreSQL com a mesma interface síncrona do DatabaseSync (exec, prepare → get/all/run/iterate).
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { copiarParaSqlite } from './copia.mjs';
import { separarComandos, traduzir } from './sql.mjs';

const ESPERA_MAXIMA_MS = 60_000;
let ponte = null;

function abrirPonte(url) {
  if (ponte) return ponte;
  const sinal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { porta: port2, sinal, url }, transferList: [port2] });
  worker.unref();
  port1.unref();
  ponte = { sinal, porta: port1 };
  return ponte;
}

function pedir(url, pedido) {
  const { sinal, porta } = abrirPonte(url);
  Atomics.store(sinal, 0, 0);
  porta.postMessage(pedido);
  if (Atomics.wait(sinal, 0, 0, ESPERA_MAXIMA_MS) === 'timed-out') throw new Error('O PostgreSQL não respondeu.');
  const { message } = receiveMessageOnPort(porta);
  if (message.ok) return message;
  const { erro } = message;
  // O código reconhece duplicidade pela mensagem do SQLite.
  const texto = erro.code === '23505' ? `UNIQUE constraint failed: ${erro.detail || erro.message}` : erro.message;
  throw Object.assign(new Error(texto), { code: erro.code });
}

export class PgDatabaseSync {
  #url;
  #schema;
  #transacao = null; // null, 'BEGIN' ou o nome do SAVEPOINT que abriu
  #traducoes = new Map();
  #chaves = new Map();

  constructor(url, schema) {
    this.#url = url;
    this.#schema = schema;
  }

  get isTransaction() {
    return this.#transacao !== null;
  }

  #enviar(texto, valores) {
    return pedir(this.#url, { schema: this.#schema, texto, valores, emTransacao: this.isTransaction && !/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(texto) });
  }

  /** Chave usada pelo INSERT OR REPLACE: a primária ou o primeiro índice único. */
  #chaveDe(tabela) {
    if (!this.#chaves.has(tabela)) {
      const r = this.#enviar(
        `SELECT i.indisprimary AS primaria, array_agg(a.attname::text ORDER BY k.n) AS colunas
         FROM pg_index i, unnest(i.indkey) WITH ORDINALITY k(attnum, n), pg_attribute a
         WHERE i.indrelid = to_regclass($1) AND i.indisunique AND a.attrelid = i.indrelid AND a.attnum = k.attnum
         GROUP BY i.indexrelid, i.indisprimary ORDER BY i.indisprimary DESC`,
        [`"${this.#schema}"."${tabela}"`]
      );
      if (!r.rows.length) throw new Error(`INSERT OR REPLACE sem chave única: ${tabela}`);
      this.#chaves.set(tabela, { chave: r.rows[0].colunas });
    }
    return this.#chaves.get(tabela);
  }

  #traduzir(sql) {
    let t = this.#traducoes.get(sql);
    if (!t) {
      t = traduzir(sql, { chaveDe: (tabela) => this.#chaveDe(tabela) });
      this.#traducoes.set(sql, t);
    }
    return t;
  }

  #comando(texto, valores) {
    const [, verbo, alvo] = /^\s*(BEGIN|COMMIT|END|ROLLBACK TO|ROLLBACK|SAVEPOINT|RELEASE)\b(?:\s+SAVEPOINT)?\s*"?(\w+)?/i.exec(texto) || [];
    if (!verbo) return this.#enviar(texto, valores);
    const v = verbo.toUpperCase();
    if (v === 'BEGIN' && this.isTransaction) throw new Error('cannot start a transaction within a transaction');
    if ((v === 'COMMIT' || v === 'END' || v === 'ROLLBACK') && !this.isTransaction) throw new Error('cannot commit - no transaction is active');
    // No SQLite um SAVEPOINT solto abre a transação; no Postgres precisa do BEGIN.
    if (v === 'SAVEPOINT' && !this.isTransaction) {
      this.#enviar('BEGIN');
      this.#transacao = alvo;
    }
    const r = this.#enviar(texto);
    if (v === 'BEGIN') this.#transacao = 'BEGIN';
    if (v === 'COMMIT' || v === 'END' || v === 'ROLLBACK') this.#transacao = null;
    if (v === 'RELEASE' && this.#transacao === alvo) {
      this.#enviar('COMMIT');
      this.#transacao = null;
    }
    return r;
  }

  exec(sql) {
    for (const parte of separarComandos(sql)) {
      // Esquema não vai para o cache: é comando único, e o INSERT OR REPLACE depende das tabelas.
      const { texto } = traduzir(parte, { chaveDe: (tabela) => this.#chaveDe(tabela) });
      if (texto) this.#comando(texto);
      if (/^\s*(CREATE|ALTER|DROP)\b/i.test(texto)) this.#chaves.clear();
    }
  }

  prepare(sql) {
    const { texto, params } = this.#traduzir(sql);
    const semOrdem = sql.replace(/order\s+by[\s\S]*$/i, '');
    const guardaRowid = /(select|,)\s*(\w+\.)?rowid\b/i.test(semOrdem);
    const executar = (args) => {
      if (!texto) return { rows: [], rowCount: 0 };
      const nomeados = args.length && args[0] !== null && typeof args[0] === 'object' && !ArrayBuffer.isView(args[0]) ? args[0] : null;
      const soltos = nomeados ? args.slice(1) : args;
      const valores = params.map((p) => (typeof p === 'number' ? soltos[p] : nomeados?.[p]) ?? null);
      const r = this.#comando(texto, valores);
      if (!guardaRowid) for (const linha of r.rows) delete linha.rowid;
      return r;
    };
    return {
      all: (...args) => executar(args).rows,
      get: (...args) => executar(args).rows[0],
      iterate: (...args) => executar(args).rows[Symbol.iterator](),
      run: (...args) => ({ changes: executar(args).rowCount, lastInsertRowid: 0 }),
    };
  }

  close() {}

  copiarParaSqlite(arquivo, somente) {
    copiarParaSqlite(this, arquivo, somente);
  }

  /** Depois de importar com ids prontos, as sequências continuam do maior. */
  ajustarSequencias() {
    const colunas = this.prepare("SELECT table_name AS tabela, column_name AS coluna FROM information_schema.columns WHERE table_schema = current_schema() AND column_default LIKE 'nextval%'").all();
    for (const c of colunas) {
      this.#enviar(`SELECT setval(pg_get_serial_sequence($1, $2), COALESCE(MAX("${c.coluna}"), 0) + 1, false) FROM "${this.#schema}"."${c.tabela}"`, [`"${this.#schema}"."${c.tabela}"`, c.coluna]);
    }
  }

  /** Apaga os schemas que começam com este nome (usado pelos testes). */
  derrubar() {
    pedir(this.#url, { op: 'derrubar', schema: this.#schema });
  }
}
