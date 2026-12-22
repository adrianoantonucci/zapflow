// Leva os dados de uma instalação SQLite para o PostgreSQL. O esquema é recriado a partir do
// próprio arquivo, então colunas acrescentadas ao longo do tempo vêm junto. Os arquivos de
// origem são abertos só para leitura.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { abrirBanco } from '../banco.mjs';

const aspas = (n) => `"${String(n).replace(/"/g, '""')}"`;

/** Tabelas na ordem em que podem ser criadas: quem é referenciado vem antes. */
function emOrdem(origem) {
  const tabelas = origem.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'consult_fts%' ORDER BY name").all();
  const porNome = new Map(tabelas.map((t) => [t.name, t]));
  const prontas = new Set();
  const saida = [];
  const visitar = (t) => {
    if (!t || prontas.has(t.name)) return;
    prontas.add(t.name);
    for (const fk of origem.prepare(`PRAGMA foreign_key_list(${aspas(t.name)})`).all()) visitar(porNome.get(fk.table));
    saida.push(t);
  };
  tabelas.forEach(visitar);
  return saida;
}

function copiarBanco(origem, destino) {
  const tabelas = emOrdem(origem);
  const contagem = [];
  destino.exec('BEGIN');
  try {
    for (const t of tabelas) destino.exec(t.sql);
    for (const t of tabelas) {
      const nomes = origem.prepare(`PRAGMA table_info(${aspas(t.name)})`).all().map((c) => c.name);
      const comRowid = !/WITHOUT\s+ROWID/i.test(t.sql) && !nomes.includes('rowid');
      const campos = comRowid ? ['rowid', ...nomes] : nomes;
      const linhas = origem.prepare(`SELECT ${campos.map((c) => (c === 'rowid' ? 'rowid AS "rowid"' : aspas(c))).join(', ')} FROM ${aspas(t.name)}`).all();
      const inserir = destino.prepare(`INSERT INTO ${aspas(t.name)} (${campos.map(aspas).join(', ')}) VALUES (${campos.map(() => '?').join(', ')})`);
      for (const [i, linha] of linhas.entries()) {
        try {
          inserir.run(...campos.map((c) => linha[c]));
        } catch (err) {
          throw new Error(`Tabela ${t.name}, linha ${i + 1}: ${err.message}`);
        }
      }
      const chegou = destino.prepare(`SELECT COUNT(*) AS n FROM ${aspas(t.name)}`).get().n;
      if (chegou !== linhas.length) throw new Error(`Tabela ${t.name}: ${linhas.length} linhas na origem, ${chegou} no destino.`);
      contagem.push([t.name, chegou]);
    }
    // Índices e gatilhos depois dos dados.
    for (const x of origem.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL").all()) destino.exec(x.sql);
    destino.ajustarSequencias();
    destino.exec('COMMIT');
  } catch (err) {
    destino.exec('ROLLBACK');
    throw err;
  }
  return contagem;
}

/**
 * @param {string} pasta a pasta data/ da instalação
 * @returns {{ schema: string, tabelas: [string, number][] }[]}
 */
export function migrar(pasta) {
  const arquivoRede = path.join(pasta, 'rede.sqlite');
  if (!fs.existsSync(arquivoRede)) throw new Error(`Não achei ${arquivoRede}.`);
  const rede = new DatabaseSync(arquivoRede, { readOnly: true });
  const bancos = [{ schema: 'rede', arquivo: arquivoRede }];
  for (const u of rede.prepare('SELECT id, principal, arquivo FROM rede_unidades').all()) {
    const arquivo = u.principal ? path.join(pasta, 'crm.sqlite') : path.join(pasta, 'unidades', u.arquivo || `${u.id}.sqlite`);
    if (!fs.existsSync(arquivo)) throw new Error(`A unidade ${u.id} está cadastrada, mas falta o arquivo ${arquivo}.`);
    bancos.push({ schema: u.principal ? 'principal' : `u_${u.id}`, arquivo });
  }
  rede.close();

  const destinos = bancos.map((b) => ({ ...b, destino: abrirBanco(b.schema) }));
  // Nunca escreve por cima: se já há tabelas, para antes de mexer em qualquer coisa.
  for (const d of destinos) {
    if (d.destino.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
      throw new Error(`O schema ${d.schema} já tem tabelas no PostgreSQL. Use um banco vazio.`);
    }
  }
  const feitos = [];
  try {
    return destinos.map((d) => {
      const origem = new DatabaseSync(d.arquivo, { readOnly: true });
      try {
        const tabelas = copiarBanco(origem, d.destino);
        feitos.push(d.destino);
        return { schema: d.schema, tabelas };
      } finally {
        origem.close();
      }
    });
  } catch (err) {
    // Falhou no meio: desfaz os schemas que esta execução preencheu (estavam vazios antes).
    for (const d of feitos) d.derrubar();
    throw err;
  }
}
