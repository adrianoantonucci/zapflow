// Regras "quando → então" (V2, Fase 2: Construtor). A empresa monta as automações dela.
//
// QUANDO (gatilho):
//   - de evento: etapa concluída, etapa travada, processo criado/concluído, proposta aceita,
//     cliente recebido de outra unidade, campo próprio mudou;
//   - de tempo: prazo de etapa chegando, cliente sem comprar há N dias, parcela vencida há N dias.
// ENTÃO (até 5 ações): avisar alguém, mandar mensagem ao cliente, criar atividade na ficha,
//   mudar o cliente de etapa no funil, abrir um processo de um modelo.
//
// Segurança:
// - Cada disparo roda uma vez só (chave única por regra).
// - Uma regra não dispara outra regra (evento com origem "regra" é ignorado): sem laço infinito.
// - Mensagem ao cliente respeita a pausa da automação (o atendente assumiu a conversa).
// - Tudo o que a regra fez fica nas execuções e na linha do tempo do cliente.
import { db, uid, localDate, unidadeAtualId, naUnidade } from './db.mjs';
import { idsDasUnidadesAtivas } from './rede.mjs';
import { aoRegistrarEvento, registrarEvento } from './rastro.mjs';
import { criarAviso } from './avisos.mjs';
import { criarProcesso } from './processos.mjs';
import { moveKanbanCard } from './kanban.mjs';
import { todasAsEtapas } from './funis.mjs';
import { sendWhatsAppTextUnified } from './whatsapp-dispatcher.mjs';
import { somarCorridos } from './calendario.mjs';

db.exec(`
  CREATE TABLE IF NOT EXISTS regras (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    ativa INTEGER NOT NULL DEFAULT 1,
    gatilho_json TEXT NOT NULL,
    acoes_json TEXT NOT NULL,
    execucoes INTEGER NOT NULL DEFAULT 0,
    ultima_em TEXT,
    criado_em TEXT NOT NULL,
    atualizado_em TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS regras_execucoes (
    id TEXT PRIMARY KEY,
    regra_id TEXT NOT NULL,
    chave TEXT NOT NULL,
    cliente_id TEXT,
    resumo TEXT NOT NULL DEFAULT '',
    resultado_json TEXT NOT NULL DEFAULT '[]',
    em TEXT NOT NULL,
    UNIQUE (regra_id, chave)
  );
  CREATE INDEX IF NOT EXISTS idx_regras_execucoes ON regras_execucoes (regra_id, em);
`);

export const GATILHOS = {
  'etapa.concluida': { nome: 'Uma etapa foi concluída', params: ['modelo_id', 'etapa'] },
  'etapa.bloqueada': { nome: 'Uma etapa travou', params: ['modelo_id', 'etapa', 'trava'] },
  'processo.criado': { nome: 'Um processo começou', params: ['modelo_id'] },
  'processo.concluido': { nome: 'Um processo terminou', params: ['modelo_id'] },
  'proposta.aceita': { nome: 'O cliente aceitou uma proposta', params: [] },
  'cliente.recebido': { nome: 'Chegou cliente de outra unidade', params: [] },
  'campo.alterado': { nome: 'Um campo próprio mudou', params: ['campo_id', 'valor'] },
  'prazo.chegando': { nome: 'O prazo de uma etapa está chegando', params: ['modelo_id', 'etapa', 'dias'], tempo: true },
  'cliente.sem_comprar': { nome: 'Cliente sem comprar há um tempo', params: ['dias'], tempo: true },
  'parcela.vencida': { nome: 'Uma parcela venceu e não foi paga', params: ['dias'], tempo: true },
};
export const ACOES = {
  avisar: { nome: 'Avisar alguém da equipe', params: ['para', 'texto'] },
  mensagem: { nome: 'Mandar mensagem ao cliente (WhatsApp)', params: ['texto'] },
  atividade: { nome: 'Criar atividade na ficha do cliente', params: ['texto'] },
  funil: { nome: 'Mudar o cliente de etapa no funil', params: ['etapa'] },
  processo: { nome: 'Abrir um processo', params: ['modelo_id'] },
};
export const VARIAVEIS = ['{cliente}', '{primeiro_nome}', '{processo}', '{etapa}', '{data}', '{valor}'];
const MAX_REGRAS = 100;
const MAX_ACOES = 5;

const erro = (status, msg) => Object.assign(new Error(msg), { statusCode: status });
const texto = (v, max) => String(v ?? '').trim().slice(0, max);
const dataBr = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '');

function formatar(r) {
  const parse = (t, p) => {
    try {
      return JSON.parse(t);
    } catch {
      return p;
    }
  };
  return { id: r.id, nome: r.nome, ativa: Boolean(r.ativa), gatilho: parse(r.gatilho_json, {}), acoes: parse(r.acoes_json, []), execucoes: r.execucoes, ultimaEm: r.ultima_em };
}

function limparRegra(corpo) {
  const nome = texto(corpo?.nome, 120);
  if (!nome) throw erro(400, 'Dê um nome à regra.');
  const g = corpo?.gatilho || {};
  const def = GATILHOS[g.tipo];
  if (!def) throw erro(400, 'Escolha o "quando".');
  const gatilho = { tipo: g.tipo };
  if (def.params.includes('modelo_id') && g.modelo_id) gatilho.modelo_id = texto(g.modelo_id, 60);
  if (def.params.includes('etapa') && g.etapa) gatilho.etapa = texto(g.etapa, 80);
  if (def.params.includes('trava') && g.trava) gatilho.trava = texto(g.trava, 20);
  if (def.params.includes('campo_id')) {
    if (!g.campo_id) throw erro(400, 'Escolha qual campo.');
    gatilho.campo_id = texto(g.campo_id, 60);
    if (g.valor !== undefined && g.valor !== '') gatilho.valor = texto(g.valor, 200);
  }
  if (def.params.includes('dias')) {
    const n = Number(g.dias);
    if (!Number.isInteger(n) || n < 0 || n > 3650) throw erro(400, 'Quantos dias? (0 a 3650)');
    gatilho.dias = n;
  }
  if (!Array.isArray(corpo?.acoes) || !corpo.acoes.length) throw erro(400, 'Escolha ao menos um "então".');
  if (corpo.acoes.length > MAX_ACOES) throw erro(400, `No máximo ${MAX_ACOES} ações por regra.`);
  const acoes = corpo.acoes.map((a, i) => {
    if (!ACOES[a?.tipo]) throw erro(400, `Ação ${i + 1}: escolha o que fazer.`);
    const out = { tipo: a.tipo };
    if (a.tipo === 'avisar') {
      out.para = texto(a.para || 'responsavel', 60);
      out.texto = texto(a.texto, 500);
    }
    if (a.tipo === 'mensagem' || a.tipo === 'atividade') {
      out.texto = texto(a.texto, a.tipo === 'mensagem' ? 1000 : 300);
      if (!out.texto) throw erro(400, `Ação ${i + 1}: escreva o texto.`);
    }
    if (a.tipo === 'funil') {
      out.etapa = texto(a.etapa, 60);
      if (!todasAsEtapas().some((s) => s.id === out.etapa)) throw erro(400, `Ação ${i + 1}: etapa do funil inválida.`);
    }
    if (a.tipo === 'processo') {
      out.modelo_id = texto(a.modelo_id, 60);
      if (!db.prepare('SELECT 1 FROM processo_modelos WHERE id = ? AND arquivado = 0').get(out.modelo_id)) throw erro(400, `Ação ${i + 1}: escolha um modelo de processo.`);
    }
    return out;
  });
  return { nome, ativa: corpo?.ativa !== false, gatilho, acoes };
}

export function listarRegras() {
  return db.prepare('SELECT * FROM regras ORDER BY criado_em').all().map(formatar);
}

export function salvarRegra(id, corpo) {
  const r = limparRegra(corpo);
  const t = new Date().toISOString();
  if (id) {
    if (!db.prepare('SELECT 1 FROM regras WHERE id = ?').get(id)) throw erro(404, 'Regra não encontrada.');
    db.prepare('UPDATE regras SET nome = ?, ativa = ?, gatilho_json = ?, acoes_json = ?, atualizado_em = ? WHERE id = ?').run(r.nome, r.ativa ? 1 : 0, JSON.stringify(r.gatilho), JSON.stringify(r.acoes), t, id);
  } else {
    if (db.prepare('SELECT COUNT(*) n FROM regras').get().n >= MAX_REGRAS) throw erro(400, `No máximo ${MAX_REGRAS} regras.`);
    id = uid('rgr');
    db.prepare('INSERT INTO regras (id, nome, ativa, gatilho_json, acoes_json, criado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, r.nome, r.ativa ? 1 : 0, JSON.stringify(r.gatilho), JSON.stringify(r.acoes), t, t);
  }
  return formatar(db.prepare('SELECT * FROM regras WHERE id = ?').get(id));
}

export function apagarRegra(id) {
  db.prepare('DELETE FROM regras WHERE id = ?').run(id);
  return { ok: true };
}

export function execucoesDe(regraId, limite = 30) {
  return db
    .prepare('SELECT * FROM regras_execucoes WHERE regra_id = ? ORDER BY em DESC LIMIT ?')
    .all(regraId, limite)
    .map((r) => ({ id: r.id, clienteId: r.cliente_id, resumo: r.resumo, em: r.em, resultado: JSON.parse(r.resultado_json || '[]') }));
}

// ── execução ─────────────────────────────────────────────────────────────
function contexto({ clienteId, processoId = null, etapa = '', data = '', valor = '' }) {
  const c = clienteId ? db.prepare('SELECT id, name, phone, ai_paused_until, dossier_json FROM contacts WHERE id = ?').get(clienteId) : null;
  const p = processoId ? db.prepare('SELECT id, numero, titulo, modelo_id, responsavel_id FROM processos WHERE id = ?').get(processoId) : null;
  return { cliente: c ? { ...c } : null, processo: p ? { ...p } : null, etapa, data, valor };
}

function preencher(t, ctx) {
  const nome = ctx.cliente?.name || '';
  return String(t || '')
    .replaceAll('{cliente}', nome)
    .replaceAll('{primeiro_nome}', nome.split(/\s+/)[0] || '')
    .replaceAll('{processo}', ctx.processo ? `${ctx.processo.numero} · ${ctx.processo.titulo}` : '')
    .replaceAll('{etapa}', ctx.etapa || '')
    .replaceAll('{data}', dataBr(ctx.data))
    .replaceAll('{valor}', ctx.valor || '');
}

const AUTOR_DA_REGRA = (regra) => ({ autorId: null, autorNome: `Regra: ${regra.nome}`, origem: 'regra' });

async function executarAcao(regra, a, ctx) {
  const c = ctx.cliente;
  const autor = AUTOR_DA_REGRA(regra);
  switch (a.tipo) {
    case 'avisar': {
      const para = a.para === 'responsavel' ? ctx.processo?.responsavel_id || null : a.para === 'gestores' ? null : a.para;
      const titulo = `${regra.nome}${c ? `: ${c.name}` : ''}`;
      criarAviso({ chave: `regra:${regra.id}:${ctx.chave}:${a.para}`, tipo: 'regra', titulo, texto: preencher(a.texto, ctx) || titulo, clienteId: c?.id || null, processoId: ctx.processo?.id || null, responsavelId: para });
      return { ok: true, detalhe: a.para === 'responsavel' && !para ? 'avisou os gestores (processo sem responsável)' : 'aviso criado' };
    }
    case 'mensagem': {
      if (!c) return { ok: false, detalhe: 'sem cliente' };
      if (c.ai_paused_until && c.ai_paused_until > new Date().toISOString()) return { ok: false, detalhe: 'não mandou: o atendente assumiu a conversa (automação pausada)' };
      const corpo = preencher(a.texto, ctx);
      const wa = await sendWhatsAppTextUnified(c.phone, corpo);
      const t = new Date().toISOString();
      db.prepare('INSERT INTO messages (id, contact_id, sender, agent_name, body, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(uid('msg'), c.id, 'ai', `Regra: ${regra.nome}`, corpo, JSON.stringify({ ...wa, regraId: regra.id }), t);
      db.prepare('UPDATE contacts SET last_message_at = ? WHERE id = ?').run(t, c.id);
      return { ok: true, detalhe: wa?.sent ? 'mensagem enviada' : `mensagem salva na conversa (${wa?.reason || 'WhatsApp não enviou'})` };
    }
    case 'atividade': {
      if (!c) return { ok: false, detalhe: 'sem cliente' };
      let dossie = {};
      try {
        dossie = JSON.parse(c.dossier_json || '{}');
      } catch {}
      const checklist = Array.isArray(dossie.checklist) ? dossie.checklist : [];
      dossie.checklist = [...checklist, { text: preencher(a.texto, ctx), done: false }];
      db.prepare('UPDATE contacts SET dossier_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(dossie), new Date().toISOString(), c.id);
      return { ok: true, detalhe: 'atividade criada' };
    }
    case 'funil': {
      if (!c) return { ok: false, detalhe: 'sem cliente' };
      moveKanbanCard({ board: 'commercial', entityId: c.id, toStage: a.etapa, actor: 'system', note: `Regra: ${regra.nome}` });
      const e = todasAsEtapas().find((s) => s.id === a.etapa);
      return { ok: true, detalhe: `cliente foi para "${e?.label || a.etapa}"${e && e.funilId !== 'principal' ? ` (funil ${e.funilNome})` : ''}` };
    }
    case 'processo': {
      if (!c) return { ok: false, detalhe: 'sem cliente' };
      db.exec('BEGIN IMMEDIATE');
      try {
        const id = criarProcesso({ clienteId: c.id, modeloId: a.modelo_id }, autor);
        db.exec('COMMIT');
        return { ok: true, detalhe: `processo aberto (${db.prepare('SELECT numero FROM processos WHERE id = ?').get(id)?.numero})` };
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
    default:
      return { ok: false, detalhe: 'ação desconhecida' };
  }
}

/** Roda a regra uma vez para esta chave. Devolve false se já tinha rodado. */
async function disparar(regra, chave, base) {
  const ctx = { ...contexto(base), chave };
  const resumo = [GATILHOS[regra.gatilho.tipo]?.nome, ctx.cliente?.name, ctx.etapa].filter(Boolean).join(' · ');
  const id = uid('rex');
  const t = new Date().toISOString();
  const r = db.prepare('INSERT OR IGNORE INTO regras_execucoes (id, regra_id, chave, cliente_id, resumo, em) VALUES (?, ?, ?, ?, ?, ?)').run(id, regra.id, chave, ctx.cliente?.id || null, resumo, t);
  if (!r.changes) return false;
  const resultado = [];
  for (const a of regra.acoes) {
    try {
      resultado.push({ acao: a.tipo, ...(await executarAcao(regra, a, ctx)) });
    } catch (e) {
      resultado.push({ acao: a.tipo, ok: false, detalhe: e.message || 'falhou' });
    }
  }
  db.prepare('UPDATE regras_execucoes SET resultado_json = ? WHERE id = ?').run(JSON.stringify(resultado), id);
  db.prepare('UPDATE regras SET execucoes = execucoes + 1, ultima_em = ? WHERE id = ?').run(t, regra.id);
  if (ctx.cliente)
    registrarEvento({
      clienteId: ctx.cliente.id,
      entidade: { tipo: 'cliente', id: ctx.cliente.id },
      tipo: 'regra.executada',
      resumo: `Regra "${regra.nome}": ${resultado.map((x) => x.detalhe).join('; ')}`,
      autor: AUTOR_DA_REGRA(regra),
    });
  return true;
}

const contem = (a, b) => String(a || '').toLowerCase().includes(String(b || '').toLowerCase());

/** Um evento aconteceu: roda as regras que batem. */
async function aoEvento(ev) {
  const regras = listarRegras().filter((r) => r.ativa && r.gatilho.tipo === ev.tipo);
  if (!regras.length) return 0;
  const processoId = ev.entidade?.tipo === 'processo' ? ev.entidade.id : null;
  const modeloId = processoId ? db.prepare('SELECT modelo_id FROM processos WHERE id = ?').get(processoId)?.modelo_id : null;
  let n = 0;
  for (const r of regras) {
    const g = r.gatilho;
    if (g.modelo_id && g.modelo_id !== modeloId) continue;
    if (g.etapa && !contem(ev.depois?.etapa, g.etapa)) continue;
    if (g.trava && ev.depois?.tipo !== g.trava) continue;
    if (g.campo_id && ev.depois?.campoId !== g.campo_id) continue;
    if (g.valor !== undefined && String(ev.depois?.valor ?? '') !== String(g.valor)) continue;
    if (await disparar(r, `ev:${ev.id}`, { clienteId: ev.clienteId, processoId, etapa: ev.depois?.etapa || '' })) n += 1;
  }
  return n;
}

const EVENTOS = new Set(Object.entries(GATILHOS).filter(([, d]) => !d.tempo).map(([k]) => k));
// Para os testes (e a tela) saberem quando terminou o que estava na fila.
let pendentes = 0;
aoRegistrarEvento((ev) => {
  if (!EVENTOS.has(ev.tipo) || ev.autor?.origem === 'regra') return;
  const unidadeId = unidadeAtualId();
  pendentes += 1;
  setImmediate(() =>
    naUnidade(unidadeId, () =>
      aoEvento(ev)
        .catch((e) => console.warn('[regras]', e.message))
        .finally(() => {
          pendentes -= 1;
        })
    )
  );
});

/** Gatilhos de tempo na unidade atual. */
export async function rodarRegrasDeTempo() {
  const regras = listarRegras().filter((r) => r.ativa && GATILHOS[r.gatilho.tipo]?.tempo);
  const hoje = localDate();
  let n = 0;
  for (const r of regras) {
    const g = r.gatilho;
    if (g.tipo === 'prazo.chegando') {
      const alvo = somarCorridos(hoje, g.dias);
      const etapas = db
        .prepare(
          `SELECT e.id, e.nome, e.data_prevista, p.id processo_id, p.cliente_id, p.modelo_id FROM processo_etapas e JOIN processos p ON p.id = e.processo_id
           WHERE p.status IN ('planejado','execucao') AND e.status IN ('nao_iniciada','andamento','bloqueada') AND e.data_prevista = ?`
        )
        .all(alvo);
      for (const e of etapas) {
        if (g.modelo_id && g.modelo_id !== e.modelo_id) continue;
        if (g.etapa && !contem(e.nome, g.etapa)) continue;
        if (await disparar(r, `prazo:${e.id}:${e.data_prevista}`, { clienteId: e.cliente_id, processoId: e.processo_id, etapa: e.nome, data: e.data_prevista })) n += 1;
      }
    }
    if (g.tipo === 'cliente.sem_comprar') {
      const limite = somarCorridos(hoje, -g.dias);
      const clientes = db.prepare("SELECT contact_id, MAX(substr(created_at, 1, 10)) ultima FROM orders WHERE contact_id IS NOT NULL GROUP BY contact_id HAVING MAX(substr(created_at, 1, 10)) <= ?").all(limite);
      for (const c of clientes) if (await disparar(r, `semcompra:${c.contact_id}:${c.ultima}`, { clienteId: c.contact_id, data: c.ultima })) n += 1;
    }
    if (g.tipo === 'parcela.vencida') {
      const limite = somarCorridos(hoje, -g.dias);
      const parcelas = db
        .prepare("SELECT id, contact_id, due_date, amount_cents, paid_cents FROM fin_entries WHERE entry_type = 'income' AND contact_id IS NOT NULL AND status NOT IN ('paid','canceled','refunded') AND due_date <= ?")
        .all(limite);
      for (const p of parcelas) {
        const valor = ((Number(p.amount_cents) - Number(p.paid_cents || 0)) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
        if (await disparar(r, `parcela:${p.id}`, { clienteId: p.contact_id, data: p.due_date, valor })) n += 1;
      }
    }
  }
  return n;
}

export function iniciarRodadaDeRegras() {
  if (process.env.NODE_ENV === 'test') return;
  const rodar = async () => {
    for (const id of idsDasUnidadesAtivas())
      await naUnidade(id, () => rodarRegrasDeTempo()).catch((e) => console.warn('[regras] unidade', id, e.message));
  };
  setTimeout(rodar, 30_000).unref?.();
  setInterval(rodar, 30 * 60_000).unref?.();
}

export function registerRegrasRoutes(app) {
  const responder = async (res, fn) => {
    try {
      res.json(await fn());
    } catch (e) {
      res.status(e.statusCode || 500).json({ error: e.message || 'Falha nas regras.' });
    }
  };
  app.get('/api/construtor/regras', (req, res) =>
    responder(res, () => ({
      regras: listarRegras(),
      gatilhos: Object.fromEntries(Object.entries(GATILHOS).map(([k, v]) => [k, { nome: v.nome, params: v.params, tempo: Boolean(v.tempo) }])),
      acoes: ACOES,
      variaveis: VARIAVEIS,
      funil: todasAsEtapas().map((s) => ({ id: s.id, nome: s.funilId === 'principal' ? s.label : `${s.funilNome} › ${s.label}` })),
    }))
  );
  app.post('/api/construtor/regras', (req, res) => responder(res, () => salvarRegra(null, req.body || {})));
  app.put('/api/construtor/regras/:id', (req, res) => responder(res, () => salvarRegra(req.params.id, req.body || {})));
  app.delete('/api/construtor/regras/:id', (req, res) => responder(res, () => apagarRegra(req.params.id)));
  app.get('/api/construtor/regras/:id/execucoes', (req, res) => responder(res, () => ({ execucoes: execucoesDe(req.params.id) })));
  app.post('/api/construtor/regras-rodar', (req, res) =>
    responder(res, async () => {
      // Espera o que estava na fila (eventos) e roda as de tempo agora.
      for (let i = 0; i < 50 && pendentes > 0; i += 1) await new Promise((r) => setTimeout(r, 20));
      return { disparos: await rodarRegrasDeTempo() };
    })
  );
}
