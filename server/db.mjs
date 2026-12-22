import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { abrirBanco } from './banco.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const BANCO_EM_MEMORIA = process.env.NODE_ENV === 'test' && process.env.ZAPFLOW_TEST_MEMORY === '1';
export const DB_PATH = BANCO_EM_MEMORIA ? ':memory:' : path.join(DATA_DIR, 'crm.sqlite');

// ─── Um banco por unidade ────────────────────────────────────────────────────
// Cada unidade da rede tem o próprio arquivo SQLite. O `db` que todo o servidor
// importa não é uma conexão: ele pergunta, a cada uso, qual unidade está sendo
// atendida agora (AsyncLocalStorage) e repassa a chamada para o banco dela.
// Assim nenhuma consulta precisa de filtro por unidade, e esquecer um filtro
// não tem como vazar dado: os dados das outras unidades nem estão no arquivo.
//
// A unidade principal é o banco de sempre (data/crm.sqlite). Quem já usava o
// ZapFlow continua nela sem perceber nada.

const principal = abrirBanco('principal', DB_PATH);
const contextoUnidade = new AsyncLocalStorage();
// Fuso da operação guardado por unidade (ver operationTimezone).
const fusoGuardado = new Map();
let abrirUnidade = null; // (unidadeId) => DatabaseSync; registrado por rede.mjs
let idPrincipal = null;
let bootFechado = false;
const ddlDoBoot = []; // CREATE/ALTER rodados na subida, reaplicados em cada banco de unidade
const ganchosDeUnidade = []; // funções de esquema e dados iniciais, rodadas em cada banco novo
const avisosSemUnidade = new Set();

const DDL = /^\s*(?:--[^\n]*\n\s*)*(CREATE|ALTER|PRAGMA)\b/i;

function conexaoAtual() {
  const st = contextoUnidade.getStore();
  if (st?.unidadeId && st.unidadeId !== idPrincipal && abrirUnidade) return abrirUnidade(st.unidadeId);
  if (!st && bootFechado) avisarSemUnidade();
  return principal;
}

// Depois da subida, todo acesso ao banco precisa saber de qual unidade é.
// Se algum caminho escapar sem unidade, ele cai na principal e deixa um aviso
// no terminal; o teste de isolamento falha se aparecer qualquer aviso.
function avisarSemUnidade() {
  const onde = (new Error().stack || '').split('\n').slice(3, 6).map((l) => l.trim()).join(' | ');
  if (avisosSemUnidade.has(onde)) return;
  avisosSemUnidade.add(onde);
  console.warn(`[unidade] acesso ao banco sem unidade definida: ${onde}`);
}

// Versão da lista de clientes, por banco: sobe a cada gravação na tabela contacts. A tela de
// Conversas pergunta "mudou?" a cada 4 s e só baixa a lista (que com 10 mil clientes passa de
// 10 MB) quando mudou de verdade.
const ESCREVE_CONTATOS = /\b(INSERT|UPDATE|DELETE|REPLACE)\b[\s\S]*?\bcontacts\b/i;
const versaoContatos = new WeakMap();
const BOOT_ID = Date.now().toString(36);
function subirVersao(conn) {
  versaoContatos.set(conn, (versaoContatos.get(conn) || 0) + 1);
}
export function versaoDosContatos() {
  return `${BOOT_ID}.${versaoContatos.get(conexaoAtual()) || 0}`;
}
function vigiarEscrita(conn, stmt) {
  return new Proxy(stmt, {
    get(alvo, prop) {
      const v = alvo[prop];
      if (prop === 'run')
        return (...args) => {
          const r = v.apply(alvo, args);
          if (r?.changes !== 0) subirVersao(conn);
          return r;
        };
      return typeof v === 'function' ? v.bind(alvo) : v;
    },
  });
}

export const db = new Proxy(
  {},
  {
    get(_alvo, prop) {
      const conn = conexaoAtual();
      if (prop === 'exec' && !bootFechado && !contextoUnidade.getStore()) {
        return (sql) => {
          if (DDL.test(String(sql))) ddlDoBoot.push(String(sql));
          if (ESCREVE_CONTATOS.test(String(sql))) subirVersao(conn);
          return conn.exec(sql);
        };
      }
      if (prop === 'prepare')
        return (sql, ...resto) => {
          const st = conn.prepare(sql, ...resto);
          return ESCREVE_CONTATOS.test(String(sql)) ? vigiarEscrita(conn, st) : st;
        };
      if (prop === 'exec')
        return (sql) => {
          if (ESCREVE_CONTATOS.test(String(sql))) subirVersao(conn);
          return conn.exec(sql);
        };
      const valor = conn[prop];
      return typeof valor === 'function' ? valor.bind(conn) : valor;
    },
  }
);

/** Roda `fn` com o banco de uma unidade. Tudo que `fn` fizer depois (await, setTimeout) continua na mesma unidade. */
export function naUnidade(unidadeId, fn) {
  return contextoUnidade.run({ unidadeId }, fn);
}

/** Contexto atual (ou null). O objeto é mutável: o filtro de acesso pode corrigir a unidade da requisição. */
export function contextoAtual() {
  return contextoUnidade.getStore() || null;
}

export function entrarNoContexto(store, fn) {
  return contextoUnidade.run(store, fn);
}

/** Guarda o resultado de uma conta pesada durante uma requisição de leitura (GET): o bootstrap
 *  pedia o mesmo resumo financeiro 3 vezes. Em escrita, ou fora de requisição, sempre recalcula. */
export function naRequisicao(chave, fn) {
  const st = contextoUnidade.getStore();
  if (!st || !st.leitura) return fn();
  if (!st.memo) st.memo = new Map();
  if (st.memo.has(chave)) return st.memo.get(chave);
  const v = fn();
  st.memo.set(chave, v);
  return v;
}

export function unidadeAtualId() {
  return contextoUnidade.getStore()?.unidadeId || idPrincipal;
}

export function ehUnidadePrincipal() {
  return unidadeAtualId() === idPrincipal;
}

/** rede.mjs informa como abrir o banco de cada unidade e qual é a principal. */
export function configurarUnidades({ abrir, principalId }) {
  abrirUnidade = abrir;
  idPrincipal = principalId;
}

/**
 * Registra uma função de esquema/dados iniciais. Ela roda agora (na unidade
 * principal, durante a subida) e de novo em todo banco de unidade que abrir.
 */
export function aoAbrirUnidade(fn) {
  ganchosDeUnidade.push(fn);
  return fn();
}

/** Prepara um banco de unidade recém-aberto: mesmo esquema e mesmos dados iniciais da principal. */
export function prepararBancoDeUnidade(conn, unidadeId) {
  conn.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  for (const sql of ddlDoBoot) {
    try {
      conn.exec(sql);
    } catch {}
  }
  return contextoUnidade.run({ unidadeId }, () => {
    for (const fn of ganchosDeUnidade) fn();
  });
}

/** Fim da subida: daqui em diante, acesso sem unidade gera aviso. */
export function fecharBoot() {
  bootFechado = true;
}

export function avisosDeAcessoSemUnidade() {
  return [...avisosSemUnidade];
}

export const bancoPrincipal = principal;

/**
 * Pixels, links curtos, webhooks e o MCP chegam sem login. Na unidade principal
 * a URL continua a mesma de sempre; nas outras ela leva ?u=<unidade>.
 */
export function comUnidade(url) {
  const id = unidadeAtualId();
  if (!id || id === idPrincipal) return url;
  return `${url}${String(url).includes('?') ? '&' : '?'}u=${encodeURIComponent(id)}`;
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    stage TEXT NOT NULL DEFAULT 'novo',
    niche TEXT NOT NULL DEFAULT 'geral',
    deal_value REAL NOT NULL DEFAULT 0,
    dossier_json TEXT NOT NULL DEFAULT '{}',
    recommended_product_id TEXT,
    last_message_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    contact_id TEXT NOT NULL,
    sender TEXT NOT NULL, -- 'client' | 'ai' | 'human' | 'system'
    agent_name TEXT,
    body TEXT NOT NULL,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL, -- 'sdr' | 'closer' | 'marketing' | 'followup' | 'support' | 'niche'
    niche TEXT NOT NULL DEFAULT 'geral',
    system_prompt TEXT NOT NULL,
    tools_json TEXT NOT NULL DEFAULT '[]',
    skills_json TEXT NOT NULL DEFAULT '[]',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    nodes_json TEXT NOT NULL,
    edges_json TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Serviço',
    price REAL NOT NULL DEFAULT 0,
    stock INTEGER NOT NULL DEFAULT -1, -- -1 = ilimitado / serviço
    description TEXT NOT NULL DEFAULT '',
    pitch TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    contact_id TEXT NOT NULL,
    product_id TEXT,
    title TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    content_md TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'sent' | 'accepted' | 'rejected'
    created_at TEXT NOT NULL,
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS meetings (
    id TEXT PRIMARY KEY,
    contact_id TEXT NOT NULL,
    title TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    meet_url TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'scheduled', -- 'scheduled' | 'done' | 'canceled'
    created_at TEXT NOT NULL,
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS suppliers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Insumos',
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    contact_id TEXT,
    customer_name TEXT NOT NULL,
    product_id TEXT,
    item_name TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    total_amount REAL NOT NULL DEFAULT 0,
    op_stage TEXT NOT NULL DEFAULT 'recebido', -- 'recebido' | 'preparo' | 'entrega' | 'concluido'
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS expenses (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Operacional',
    amount REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS custom_tools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL DEFAULT 'GET',
    url TEXT NOT NULL,
    headers_json TEXT NOT NULL DEFAULT '{}',
    body_template TEXT NOT NULL DEFAULT '',
    sample_input TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS consult_knowledge (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    blurb TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    payload_json TEXT NOT NULL DEFAULT '{}',
    hits INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS consult_chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'Nova consulta',
    preview TEXT NOT NULL DEFAULT '',
    saved INTEGER NOT NULL DEFAULT 0,
    turns_json TEXT NOT NULL DEFAULT '[]',
    focus_json TEXT NOT NULL DEFAULT 'null',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Safe migrations for existing SQLite databases
try { db.exec('ALTER TABLE products ADD COLUMN min_stock INTEGER NOT NULL DEFAULT 5'); } catch {}
try { db.exec('ALTER TABLE products ADD COLUMN supplier_id TEXT'); } catch {}
try { db.exec("ALTER TABLE custom_tools ADD COLUMN sample_input TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE proposals ADD COLUMN doc_type TEXT NOT NULL DEFAULT 'proposta'"); } catch {}
try { db.exec("ALTER TABLE agents ADD COLUMN skills_json TEXT NOT NULL DEFAULT '[]'"); } catch {}

/** Lê a configuração gravada nesta unidade, sem herança. */
export function getSettingDaUnidade(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return row.value;
  }
}

export function setSettingDaUnidade(key, value) {
  if (key === 'google_calendar_config') fusoGuardado.clear();
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, serialized);
}

// Herança de configuração (padrões da empresa): server/padroes.mjs registra quais chaves
// podem vir da empresa e como ler/gravar. Sem registro, tudo é da unidade, como sempre foi.
let heranca = null;
export function definirHerancaDeConfiguracao(h) {
  heranca = h;
}

export function getSetting(key, fallback = null) {
  if (heranca?.chaves.has(key)) return heranca.ler(key, fallback);
  return getSettingDaUnidade(key, fallback);
}

export function setSetting(key, value) {
  if (key === 'google_calendar_config') fusoGuardado.clear();
  if (heranca?.chaves.has(key) && heranca.gravar(key, value)) return;
  setSettingDaUnidade(key, value);
}

// Data "YYYY-MM-DD" no fuso da operação. O servidor costuma rodar em UTC, e
// toISOString().slice(0, 10) vira o dia seguinte a partir das 21h de Brasília.
// O fuso é o configurado em Conexões → Agenda (o mesmo da agenda); padrão: São Paulo.
export const OPERATION_TZ = 'America/Sao_Paulo';
// O fuso fica guardado por 1 s por unidade: o financeiro chama localDate milhares de vezes por
// requisição, e cada chamada lia a configuração do banco e criava um Intl novo.
export function operationTimezone() {
  const chave = unidadeAtualId() || '';
  const agora = Date.now();
  const g = fusoGuardado.get(chave);
  if (g && g.ate > agora) return g.tz;
  let tz = OPERATION_TZ;
  const conf = getSetting('google_calendar_config', {})?.automation?.timezone;
  try {
    if (conf) {
      new Intl.DateTimeFormat('en-US', { timeZone: conf });
      tz = conf;
    }
  } catch {}
  fusoGuardado.set(chave, { tz, ate: agora + 1000 });
  return tz;
}
const formatoDoFuso = new Map();
export function localDate(d = new Date()) {
  const tz = operationTimezone();
  let f = formatoDoFuso.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    formatoDoFuso.set(tz, f);
  }
  return f.format(new Date(d));
}

const relogioDoFuso = new Map();
function partesNoFuso(ms) {
  const tz = operationTimezone();
  let f = relogioDoFuso.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    relogioDoFuso.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
  return p;
}

/** Hora (0–23) no fuso da operação. */
export function horaLocal(d = new Date()) {
  return partesNoFuso(new Date(d).getTime()).hour % 24;
}

/**
 * Instante (ISO em UTC) da meia-noite do dia `dia` (AAAA-MM-DD) no fuso da operação.
 * Os horários são gravados em UTC: "de hoje" é created_at >= inicioDoDiaLocal(), não LIKE 'AAAA-MM-DD%'.
 */
export function inicioDoDiaLocal(dia = localDate()) {
  const [y, m, d] = String(dia).slice(0, 10).split('-').map(Number);
  const alvo = Date.UTC(y, m - 1, d);
  const leitura = (ms) => {
    const p = partesNoFuso(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  };
  // O deslocamento de 12 h antes e 12 h depois cobre o horário de verão. Fica o primeiro instante
  // que já cai no dia: se a meia-noite não existe (o relógio pula para 01:00), é a 01:00.
  const candidatos = [alvo - 12 * 3_600_000, alvo + 12 * 3_600_000]
    .map((ms) => alvo - (leitura(ms) - ms))
    .filter((t) => leitura(t) >= alvo && leitura(t) < alvo + 86_400_000)
    .sort((a, b) => a - b);
  return new Date(candidatos[0] ?? alvo - (leitura(alvo) - alvo)).toISOString();
}

/** [início, fim) do dia no fuso da operação, em ISO UTC, para comparar com created_at. */
export function limitesDoDiaLocal(dia = localDate()) {
  const seguinte = new Date(Date.parse(`${String(dia).slice(0, 10)}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return [inicioDoDiaLocal(dia), inicioDoDiaLocal(seguinte)];
}

/**
 * Marcos do mês no fuso da unidade aberta, em ISO UTC (como os horários são gravados):
 * início deste mês, início do mês passado, o mesmo instante do mês passado (fimPassado), o fim do mesmo
 * dia do mês passado (fimDiaPassado) e a meia-noite de hoje.
 */
export function marcosDoMes(agora = Date.now()) {
  const dia = localDate(agora);
  const [y, m, d] = dia.split('-').map(Number);
  const p2 = (n) => String(n).padStart(2, '0');
  const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1];
  const diasNoPassado = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  const meiaNoite = inicioDoDiaLocal(dia);
  const diaPassado = `${py}-${p2(pm)}-${p2(Math.min(d, diasNoPassado))}`;
  const [iniDiaPassado, fimDiaPassado] = limitesDoDiaLocal(diaPassado);
  return {
    iniMes: inicioDoDiaLocal(`${y}-${p2(m)}-01`),
    iniPassado: inicioDoDiaLocal(`${py}-${p2(pm)}-01`),
    fimPassado: new Date(Date.parse(iniDiaPassado) + (agora - Date.parse(meiaNoite))).toISOString(),
    fimDiaPassado,
    meiaNoite,
  };
}

/**
 * Dia (AAAA-MM-DD) de um momento, no fuso da operação. Data que já vem pronta passa igual.
 * Cortar o ISO em UTC (created_at.slice(0, 10)) joga para o dia seguinte das 21h à meia-noite de Brasília.
 */
export function localDay(value) {
  if (value == null || value === '') return localDate();
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s.slice(0, 10) : localDate(d);
}

export function uid(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function seedDefaults() {
  if (!getSetting('mcp_token')) {
    setSetting('mcp_token', 'zfw_' + crypto.randomBytes(20).toString('hex'));
  }
  if (!getSetting('ai_config')) {
    setSetting('ai_config', {
      provider: 'openai',
      model: 'gpt-5-mini',
      apiKey: '',
      baseUrl: '',
      autoReply: true,
      autoDossier: true,
    });
  }
  if (!getSetting('active_packs')) {
    setSetting('active_packs', ['advogado', 'nutricionista', 'agencia', 'loja', 'imobiliaria', 'infoprodutor']);
  }
  if (!getSetting('workspace_profile')) {
    setSetting('workspace_profile', {
      businessName: 'Minha Empresa',
      ownerName: 'Você',
      defaultMeetBase: 'https://meet.google.com/new',
      tone: 'Consultivo, direto e humano em português do Brasil',
    });
  }
  if (!getSetting('commercial_stages')) {
    setSetting('commercial_stages', [
      { id: 'novo', label: 'Novo' },
      { id: 'qualificacao', label: 'Em análise' },
      { id: 'proposta', label: 'Proposta' },
      { id: 'reuniao', label: 'Reunião' },
      { id: 'fechado', label: 'Fechado' },
    ]);
  }
  if (!getSetting('operational_stages')) {
    setSetting('operational_stages', [
      { id: 'recebido', label: 'Recebido' },
      { id: 'preparo', label: 'Em andamento' },
      { id: 'entrega', label: 'Pronto / Envio' },
      { id: 'concluido', label: 'Concluído' },
    ]);
  }

  // Seed default agents if empty
  const agentCount = db.prepare('SELECT COUNT(*) as c FROM agents').get().c;
  if (agentCount === 0) {
    const now = new Date().toISOString();
    const defaultAgents = [
      {
        id: 'ag_sdr',
        name: 'Clara · Triagem & SDR',
        role: 'sdr',
        niche: 'geral',
        system_prompt:
          'Você faz o primeiro atendimento no WhatsApp com empatia e objetividade. Descubra a dor real do cliente, urgência e orçamento com no máximo 1 pergunta por vez. Atualize o dossiê do cliente e indique o melhor produto do catálogo.',
        tools: ['update_dossier', 'match_product', 'schedule_meet'],
      },
      {
        id: 'ag_closer',
        name: 'Marcos · Oferta & Proposta',
        role: 'closer',
        niche: 'geral',
        system_prompt:
          'Você analisa o dossiê do cliente e o catálogo de produtos/estoque, monta uma proposta sob medida explicando como resolve a dor específica dele e conduz para fechamento ou reunião no Meet.',
        tools: ['match_product', 'create_proposal', 'check_stock'],
      },
      {
        id: 'ag_followup',
        name: 'Lia · Follow-up & Marketing',
        role: 'followup',
        niche: 'geral',
        system_prompt:
          'Você faz follow-up inteligente baseado no contexto real do dossiê (nunca mande "oi sumiu"). Traga um dado útil, prova social ou condição especial conectada à necessidade do cliente.',
        tools: ['read_dossier', 'send_campaign'],
      },
      {
        id: 'ag_adv',
        name: 'Dr. IA · Triagem & DataJud',
        role: 'niche',
        niche: 'advogado',
        system_prompt:
          'Você acolhe clientes de escritório de advocacia, organiza os fatos para resumo da causa ao advogado (sem dar parecer definitivo nem prometer ganho de causa) e consulta movimentações no DataJud CNJ traduzindo o juridiquês em 2 linhas simples.',
        tools: ['datajud_lookup', 'update_dossier'],
      },
    ];
    const stmt = db.prepare(
      'INSERT INTO agents (id, name, role, niche, system_prompt, tools_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
    );
    for (const a of defaultAgents) {
      stmt.run(a.id, a.name, a.role, a.niche, a.system_prompt, JSON.stringify(a.tools), now);
    }
  }

  // Seed default visual workflow (React Flow)
  const wfCount = db.prepare('SELECT COUNT(*) as c FROM workflows').get().c;
  if (wfCount === 0) {
    const nodes = [
      { id: 'n1', type: 'default', position: { x: 40, y: 150 }, data: { label: 'Gatilho: Nova mensagem WhatsApp', kind: 'trigger', config: 'Qualquer mensagem recebida via Baileys' } },
      { id: 'n2', type: 'default', position: { x: 310, y: 150 }, data: { label: 'Estudo do Cliente (Dossiê Vivo)', kind: 'dossier', config: 'Extrai dor, orçamento, nicho e intenção' } },
      { id: 'n3', type: 'default', position: { x: 590, y: 40 }, data: { label: 'Agente Triagem & SDR', kind: 'agent', agentId: 'ag_sdr', config: 'Qualifica e faz match com catálogo' } },
      { id: 'n4', type: 'default', position: { x: 590, y: 165 }, data: { label: 'Superpoder de Nicho (DataJud / Nutri / Site)', kind: 'pack', config: 'Executa consulta externa conforme o nicho' } },
      { id: 'n5', type: 'default', position: { x: 590, y: 290 }, data: { label: 'Agente Oferta & Proposta', kind: 'agent', agentId: 'ag_closer', config: 'Gera proposta personalizada + checa estoque' } },
      { id: 'n6', type: 'default', position: { x: 900, y: 100 }, data: { label: 'Agenda Google Meet', kind: 'meeting', config: 'Sugere horário e gera link da reunião' } },
      { id: 'n7', type: 'default', position: { x: 900, y: 245 }, data: { label: 'Agente Follow-up (24h)', kind: 'followup', agentId: 'ag_followup', config: 'Retoma conversa com base no dossiê' } },
    ];
    const edges = [
      { id: 'e1-2', source: 'n1', target: 'n2', animated: true },
      { id: 'e2-3', source: 'n2', target: 'n3', label: 'Lead novo', animated: true },
      { id: 'e2-4', source: 'n2', target: 'n4', label: 'Nº Processo / URL / Anamnese', animated: true },
      { id: 'e2-5', source: 'n2', target: 'n5', label: 'Pediu preço / proposta', animated: true },
      { id: 'e3-6', source: 'n3', target: 'n6', label: 'Qualificado' },
      { id: 'e5-7', source: 'n5', target: 'n7', label: 'Sem resposta' },
    ];
    db.prepare(
      'INSERT INTO workflows (id, name, description, nodes_json, edges_json, active, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
    ).run(
      'wf_main',
      'Fluxo Principal · Atendimento ao Fechamento',
      'Recebe no WhatsApp, estuda o cliente, aciona o pacote do nicho, envia proposta e agenda Meet.',
      JSON.stringify(nodes),
      JSON.stringify(edges),
      new Date().toISOString()
    );
  }

  // Clientes, produtos, pedidos e despesas de exemplo só na unidade principal:
  // unidade nova da rede nasce limpa (e não suja o mapa com clientes de mentira).
  if (!ehUnidadePrincipal()) return;

  // Seed example products (clearly labeled as examples)
  const prodCount = db.prepare('SELECT COUNT(*) as c FROM products').get().c;
  if (prodCount === 0) {
    const now = new Date().toISOString();
    const prods = [
      ['prod_site', 'Landing Page de Alta Conversão', 'Agência / Sites', 1990, -1, 'Site sob medida, rápido e integrado ao WhatsApp.', 'Ideal para negócios que perdem clientes por não terem site profissional.'],
      ['prod_nutri', 'Acompanhamento Nutricional Trimestral', 'Nutricionista', 750, -1, '3 consultas + plano alimentar personalizado + suporte no WhatsApp.', 'Perfeito para quem busca constância e resultado sustentável.'],
      ['prod_adv', 'Consultoria & Ação Trabalhista / Cível', 'Advocacia', 2500, -1, 'Análise completa de documentos + acompanhamento transparente.', 'Atendimento humanizado com atualizações claras no WhatsApp.'],
      ['prod_kit', 'Kit Automação Comercial (Estoque Exemplo)', 'Loja / Produto', 497, 18, 'Produto físico/digital de exemplo com controle de estoque vivo.', 'Pronta entrega com envio imediato.'],
    ];
    const stmt = db.prepare(
      'INSERT INTO products (id, name, category, price, stock, description, pitch, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)'
    );
    for (const p of prods) stmt.run(...p, now);
  }

  // Seed 2 example contacts so user sees Dossiê Vivo immediately on first open
  const contactCount = db.prepare('SELECT COUNT(*) as c FROM contacts').get().c;
  if (contactCount === 0) {
    const now = new Date().toISOString();
    const c1 = 'cnt_demo1';
    const c2 = 'cnt_demo2';
    db.prepare(
      'INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, recommended_product_id, last_message_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      c1,
      'Mariana Costa (Exemplo)',
      '5511999990001',
      'qualificacao',
      'agencia',
      1990,
      JSON.stringify({
        summary: 'Dona de clínica estética quer refazer o site porque o atual não converte no celular.',
        pain: 'Site lento no 4G e sem botão claro de WhatsApp',
        budget: 'Até R$ 2.500',
        urgency: 'Alta (quer lançar campanha na próxima semana)',
        nextStep: 'Enviar proposta da Landing Page + agendar Meet de 15 min',
        tags: ['quente', 'site', 'clínica'],
      }),
      'prod_site',
      now,
      now
    );
    db.prepare(
      'INSERT INTO messages (id, contact_id, sender, agent_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid('msg'), c1, 'client', null, 'Oi! Vi seu trabalho e preciso de um site novo pra minha clínica, o meu atual tá muito feio no celular.', now);
    db.prepare(
      'INSERT INTO messages (id, contact_id, sender, agent_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid('msg'), c1, 'ai', 'Clara · Triagem & SDR', 'Oi Mariana! Perfeito — pra eu já te mandar a proposta certa, você quer focar em agendamento direto no WhatsApp e já tem um prazo ideal pra colocar no ar?', now);

    db.prepare(
      'INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, recommended_product_id, last_message_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      c2,
      'Carlos Eduardo (Exemplo)',
      '5521988880002',
      'proposta',
      'advogado',
      2500,
      JSON.stringify({
        summary: 'Cliente quer saber andamento do processo trabalhista e entender se cabe recurso.',
        pain: 'Falta de clareza sobre a última movimentação do processo',
        budget: 'A confirmar',
        urgency: 'Média',
        nextStep: 'Consultar nº CNJ no DataJud e traduzir a última movimentação',
        tags: ['advocacia', 'datajud'],
      }),
      'prod_adv',
      now,
      now
    );
    db.prepare(
      'INSERT INTO messages (id, contact_id, sender, agent_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uid('msg'), c2, 'client', null, 'Doutor, saiu alguma novidade no meu processo essa semana? Não entendi nada daquele termo conclusos.', now);
  }

  // Seed 1 example supplier, 1 operational order and 1 expense so user sees Caixa & Operação alive
  const supCount = db.prepare('SELECT COUNT(*) as c FROM suppliers').get().c;
  if (supCount === 0) {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO suppliers (id, name, phone, category, notes, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'sup_demo1',
      'Distribuidora Central (Exemplo)',
      '5511977770001',
      'Insumos & Embalagens',
      'Entrega no dia seguinte para pedidos até 22h.',
      now
    );
    db.prepare("UPDATE products SET min_stock = 5, supplier_id = 'sup_demo1' WHERE id = 'prod_kit'").run();
  }

  const ordCount = db.prepare('SELECT COUNT(*) as c FROM orders').get().c;
  if (ordCount === 0) {
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO orders (id, contact_id, customer_name, product_id, item_name, quantity, total_amount, op_stage, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('ord_demo1', 'cnt_demo1', 'Mariana Costa (Exemplo)', 'prod_kit', 'Kit Automação Comercial (Estoque Exemplo)', 2, 994, 'preparo', 'Prioridade para entrega hoje', now);
  }

  const expCount = db.prepare('SELECT COUNT(*) as c FROM expenses').get().c;
  if (expCount === 0) {
    const now = new Date().toISOString();
    db.prepare('INSERT INTO expenses (id, title, category, amount, created_at) VALUES (?, ?, ?, ?, ?)').run(
      'exp_demo1',
      '5 motoboys do turno (Exemplo)',
      'Motoboy',
      175,
      now
    );
  }
}

aoAbrirUnidade(seedDefaults);
