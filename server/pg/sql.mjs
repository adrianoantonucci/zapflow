// Traduz o SQL escrito para SQLite para o PostgreSQL. Trabalha sobre tokens, para não mexer
// no que está dentro de textos e comentários.
const PADRAO = /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[@:$][A-Za-z_]\w*|\?\d*|[A-Za-zÀ-ÿ_][\wÀ-ÿ]*|\d+(?:\.\d+)?|<>|!=|<=|>=|==|\|\||::|./g;

const ehEspaco = (t) => /^(\s|--|\/\*)/.test(t);
const palavra = (t) => (t || '').toUpperCase();
const tokens = (sql) => (String(sql).match(PADRAO) || []).filter((t) => !ehEspaco(t));

function fecha(t, i) {
  for (let j = i, n = 0; j < t.length; j++) {
    if (t[j] === '(') n++;
    else if (t[j] === ')' && --n === 0) return j;
  }
  return t.length - 1;
}

function abre(t, i) {
  for (let j = i, n = 0; j >= 0; j--) {
    if (t[j] === ')') n++;
    else if (t[j] === '(' && --n === 0) return j;
  }
  return 0;
}

/** Começo da expressão que termina em i: coluna, tabela.coluna ou chamada de função. */
function inicioDaExpressao(t, i) {
  let j = i;
  if (t[j] === ')') {
    j = abre(t, j);
    if (/^[A-Za-z_]/.test(t[j - 1] || '')) j--;
  }
  while (t[j - 1] === '.') j -= 2;
  return j;
}

function semCaixa(t) {
  for (let i = 0; i < t.length; i++) {
    if (palavra(t[i]) !== 'COLLATE' || palavra(t[i + 1]) !== 'NOCASE') continue;
    t.splice(i, 2);
    const antes = palavra(t[i - 2]);
    if (antes === 'ILIKE' || antes === 'LIKE') { i--; continue; }
    const ini = inicioDaExpressao(t, i - 1);
    // = ? COLLATE NOCASE: o outro lado também perde a caixa.
    if (t[ini - 1] === '=') {
      const esq = inicioDaExpressao(t, ini - 2);
      t.splice(ini, i - ini, 'lower', '(', ...t.slice(ini, i), ')');
      t.splice(esq, ini - 1 - esq, 'lower', '(', ...t.slice(esq, ini - 1), ')');
      continue;
    }
    t.splice(ini, i - ini, 'lower', '(', ...t.slice(ini, i), ')');
    const depois = ini + (i - ini) + 3;
    if (palavra(t[depois]) === 'IN' && t[depois + 1] === '(' && palavra(t[depois + 2]) !== 'SELECT') {
      for (let j = depois + 2; j < fecha(t, depois + 1); j += 2) {
        if (t[j] === '?') { t.splice(j, 1, 'lower', '(', '?', ')'); j += 3; }
      }
    } else if (t[depois] === '=') {
      t.splice(depois + 1, 1, 'lower', '(', t[depois + 1], ')');
    }
    i = depois;
  }
}

/** MIN(a, b) e MAX(a, b) do SQLite são LEAST e GREATEST. */
function menorMaior(t) {
  for (let i = 0; i < t.length; i++) {
    const f = palavra(t[i]);
    if ((f !== 'MIN' && f !== 'MAX') || t[i + 1] !== '(') continue;
    const fim = fecha(t, i + 1);
    for (let j = i + 2; j < fim; j++) {
      if (t[j] === '(') j = fecha(t, j);
      else if (t[j] === ',') { t[i] = f === 'MIN' ? 'LEAST' : 'GREATEST'; break; }
    }
  }
}

/** SQLite põe NULL primeiro no ASC e por último no DESC; o Postgres faz o contrário. */
function ordemDosNulos(t) {
  for (let i = 0; i < t.length; i++) {
    if (palavra(t[i]) !== 'ORDER' || palavra(t[i + 1]) !== 'BY') continue;
    let j = i + 2;
    let desc = false;
    for (; j <= t.length; j++) {
      const p = palavra(t[j]);
      if (p === '(') { j = fecha(t, j); continue; }
      const fim = j === t.length || [')', ';', 'LIMIT', 'OFFSET', 'ROWS', 'RANGE'].includes(p);
      if (p === 'DESC') desc = true;
      if (p === 'NULLS') { j++; desc = null; continue; }
      if (fim || p === ',') {
        if (desc !== null) { t.splice(j, 0, 'NULLS', desc ? 'LAST' : 'FIRST'); j += 2; }
        desc = false;
        if (fim && t[j] !== ',') break;
      }
    }
  }
}

/** json_set(coluna, '$.a', json(?), '$.b', ?) vira jsonb_set encadeado. */
function jsonSet(t) {
  for (let i = 0; i < t.length; i++) {
    if (palavra(t[i]) !== 'JSON_SET' || t[i + 1] !== '(') continue;
    const fim = fecha(t, i + 1);
    const args = [[]];
    for (let j = i + 2; j < fim; j++) {
      if (t[j] === '(') { const f = fecha(t, j); args[args.length - 1].push(...t.slice(j, f + 1)); j = f; }
      else if (t[j] === ',') args.push([]);
      else args[args.length - 1].push(t[j]);
    }
    let saida = ['(', ...args[0], ')', '::', 'jsonb'];
    for (let k = 1; k + 1 < args.length; k += 2) {
      const chaves = `'{${args[k][0].slice(3, -1).split('.').join(',')}}'`;
      const v = args[k + 1];
      const valor = palavra(v[0]) === 'JSON' ? [...v.slice(1), '::', 'jsonb'] : ['to_jsonb', '(', ...v, '::', 'text', ')'];
      saida = ['jsonb_set', '(', ...saida, ',', chaves, ',', 'coalesce', '(', ...valor, ',', "'null'::jsonb", ')', ')'];
    }
    t.splice(i, fim - i + 1, '(', ...saida, ')', '::', 'text');
  }
}

function esquema(t) {
  if (palavra(t[0]) === 'CREATE' && palavra(t[1]) === 'TABLE') {
    for (let i = 0; i < t.length; i++) {
      if (palavra(t[i]) === 'INTEGER' && palavra(t[i + 3]) === 'AUTOINCREMENT') t.splice(i, 4, 'BIGSERIAL', 'PRIMARY', 'KEY');
    }
    const ini = t.indexOf('(');
    // Toda tabela do SQLite tem rowid, e o código ordena por ele.
    if (ini > 0 && !t.some((x, i) => palavra(x) === 'ROWID' && (t[i - 1] === '(' || t[i - 1] === ','))) {
      t.splice(fecha(t, ini), 0, ',', 'rowid', 'BIGSERIAL');
      // Restrições de tabela (PRIMARY KEY (...), FOREIGN KEY ...) podem vir antes da coluna.
    }
  }
  if (palavra(t[0]) === 'CREATE' || palavra(t[0]) === 'ALTER') {
    for (let i = 0; i < t.length; i++) {
      const p = palavra(t[i]);
      // INTEGER do SQLite aceita quebrado (quantidade 0,4); NUMERIC também.
      if (p === 'INTEGER') t[i] = 'NUMERIC';
      else if (p === 'REAL') t[i] = 'DOUBLE PRECISION';
      else if (p === 'BLOB') t[i] = 'BYTEA';
    }
  }
}

/**
 * @param {string} sql
 * @param {{ chaveDe?: (tabela: string) => { chave: string[] } }} opcoes chaveDe é usada no INSERT OR REPLACE.
 * @returns {{ texto: string, params: (number|string)[] }} params: posição (?) ou nome (@x) de cada $n.
 */
export function traduzir(sql, { chaveDe } = {}) {
  const t = tokens(sql);
  while (t[t.length - 1] === ';') t.pop();

  if (palavra(t[0]) === 'PRAGMA') {
    if (palavra(t[1]) !== 'TABLE_INFO') return { texto: '', params: [] };
    const tabela = t[3].replace(/^["']|["']$/g, '');
    return {
      texto: `SELECT ordinal_position - 1 AS cid, column_name::text AS name, upper(data_type::text) AS type,
        (is_nullable = 'NO')::int AS "notnull", column_default::text AS dflt_value, 0 AS pk
        FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${tabela.replace(/'/g, "''")}'
        AND column_name <> 'rowid' ORDER BY ordinal_position`,
      params: [],
    };
  }
  if (palavra(t[0]) === 'CREATE' && palavra(t[1]) === 'VIRTUAL') throw new Error('Tabela virtual (FTS5) não existe no PostgreSQL.');
  // Só existe um tipo de gatilho no projeto: o que recusa alterar ou apagar.
  if (palavra(t[0]) === 'CREATE' && palavra(t[1]) === 'TRIGGER') {
    const texto = tokens(sql).join(' ');
    const m = /TRIGGER (?:IF NOT EXISTS )?(\w+) BEFORE (\w+) ON (\w+) BEGIN SELECT RAISE \( ABORT , ('(?:''|[^'])*') \)/i.exec(texto);
    if (!m) throw new Error('Gatilho sem tradução para PostgreSQL.');
    return { texto: `CREATE OR REPLACE TRIGGER ${m[1]} BEFORE ${m[2]} ON ${m[3]} FOR EACH ROW EXECUTE FUNCTION compat.recusar(${m[4]})`, params: [] };
  }
  if (palavra(t[0]) === 'DROP' && palavra(t[1]) === 'TRIGGER') {
    const nome = t[t.length - 1];
    return { texto: `DO $$ DECLARE r record; BEGIN FOR r IN SELECT c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
      WHERE g.tgname = '${nome}' AND c.relnamespace = current_schema()::regnamespace
      LOOP EXECUTE format('DROP TRIGGER ${nome} ON %I', r.relname); END LOOP; END $$`, params: [] };
  }
  if (palavra(t[0]) === 'BEGIN') return { texto: 'BEGIN', params: [] };

  // INSERT OR IGNORE / OR REPLACE
  if (palavra(t[0]) === 'INSERT' && palavra(t[1]) === 'OR') {
    const modo = palavra(t[2]);
    t.splice(1, 2);
    if (modo === 'IGNORE') t.push('ON', 'CONFLICT', 'DO', 'NOTHING');
    else {
      const tabela = t[2].replace(/"/g, '');
      const { chave } = chaveDe(tabela);
      const colunas = t.slice(4, fecha(t, 3)).filter((x) => x !== ',');
      const resto = colunas.filter((c) => !chave.includes(c.replace(/"/g, '')));
      t.push('ON', 'CONFLICT', '(', chave.map((c) => `"${c}"`).join(', '), ')', 'DO');
      if (resto.length) t.push('UPDATE', 'SET', resto.map((c) => `${c} = excluded.${c}`).join(', '));
      else t.push('NOTHING');
    }
  }

  esquema(t);
  for (let i = 0; i < t.length; i++) {
    const p = palavra(t[i]);
    if (p === 'LIKE') t[i] = 'ILIKE';
    else if (p === '==') t[i] = '=';
    // IS ? (comparação que aceita nulo)
    else if (p === 'IS') {
      const nao = palavra(t[i + 1]) === 'NOT';
      const prox = palavra(t[i + (nao ? 2 : 1)]);
      if (!['NULL', 'TRUE', 'FALSE', 'DISTINCT'].includes(prox)) t.splice(i, nao ? 2 : 1, ...(nao ? ['IS', 'DISTINCT', 'FROM'] : ['IS', 'NOT', 'DISTINCT', 'FROM']));
    }
  }
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '""') t[i] = "''";
    else if (palavra(t[i]) === 'DATE' && t[i + 1] === '(' && t[i - 1] !== '.') t[i] = 'compat.date';
    else if (palavra(t[i]) === 'STRFTIME' && t[i + 2] === "'%s'") t.splice(i, 4, 'compat.epoch', '(');
    // No SQLite, LIMIT -1 é "sem limite".
    else if (palavra(t[i]) === 'LIMIT' && /^[?@:$]/.test(t[i + 1] || '')) t.splice(i + 1, 1, 'compat.limite', '(', t[i + 1], ')');
  }
  jsonSet(t);
  semCaixa(t);
  menorMaior(t);
  ordemDosNulos(t);

  const params = [];
  const nomes = new Map();
  let posicao = 0;
  const saida = t.map((x, i) => {
    if (x[0] === '?') {
      params.push(x.length > 1 ? Number(x.slice(1)) - 1 : posicao++);
      return `$${params.length}${palavra(t[i + 1]) === 'IS' && palavra(t[i + 2]) !== 'DISTINCT' ? '::text' : ''}`;
    }
    if (/^[@:$][A-Za-z_]/.test(x)) {
      const nome = x.slice(1);
      if (!nomes.has(nome)) { params.push(nome); nomes.set(nome, params.length); }
      return `$${nomes.get(nome)}${palavra(t[i + 1]) === 'IS' && palavra(t[i + 2]) !== 'DISTINCT' ? '::text' : ''}`;
    }
    // Apelidos e colunas em camelCase: sem aspas o Postgres devolve tudo minúsculo.
    if (/^[A-Za-zÀ-ÿ_]/.test(x) && /[a-zà-ÿ]/.test(x) && /[A-ZÀ-Þ]/.test(x)) return `"${x}"`;
    return x;
  });
  const texto = saida.join(' ').replace(/ \. /g, '.').replace(/ :: /g, '::');
  return { texto, params };
}

/** Separa um bloco com vários comandos (db.exec). */
export function separarComandos(sql) {
  const partes = [];
  let atual = '';
  for (const x of String(sql).match(PADRAO) || []) {
    // O ; de dentro de um gatilho não separa comandos: ele vai até o END.
    const gatilho = /^CREATE TRIGGER\b/i.test(tokens(atual).join(' ')) && !tokens(atual).some((y) => palavra(y) === 'END');
    if (x === ';' && !gatilho) { partes.push(atual); atual = ''; } else atual += x;
  }
  partes.push(atual);
  return partes.filter((p) => tokens(p).length);
}
