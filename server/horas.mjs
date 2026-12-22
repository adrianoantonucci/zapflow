// Horas trabalhadas e horas extras automáticas (V2).
//
// - Apontamento: minutos de uma pessoa num dia, ligados (ou não) a um processo e etapa. Vem do
//   cronômetro (iniciar/parar) ou é lançado à mão. Nada some: cancelar guarda o motivo (P6).
// - Jornada por pessoa (vale em todas as unidades): minutos esperados por dia da semana e o custo da
//   hora. Sem jornada própria, vale o ajuste da empresa (horas.jornada_minutos nos dias úteis).
// - Extras automáticas: a cada lançamento o dia da pessoa é recalculado somando TODAS as unidades.
//   O que passa da jornada do dia é extra (+horas.adicional_pct). Domingo e feriado: tudo é extra
//   (+horas.adicional_domingo_pct). Os lançamentos mais tardios do dia é que viram extra.
// - Custo: minutos normais × custo/hora + extras × custo/hora × (1 + adicional). Entra no custo
//   real do processo (recursos.mjs) e na carga da equipe (Central de gestão).
// - Passou do limite de extras na semana: aviso para quem recebe os avisos da unidade.
import { db, uid, localDate, naUnidade, unidadeAtualId, aoAbrirUnidade } from './db.mjs';
import { redeDb, ehDono, idsDasUnidadesAtivas, unidadesPermitidas } from './rede.mjs';
import { permissoesNaUnidade, pode, temEspecial } from './permissoes.mjs';
import { lerAjuste } from './ajustes.mjs';
import { criarAviso } from './avisos.mjs';
import { registrarEvento, autorDaRequisicao } from './rastro.mjs';
import { dataValida, ehDiaUtil, feriadosNacionais, somarCorridos } from './calendario.mjs';

aoAbrirUnidade(() => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS apontamentos (
      id TEXT PRIMARY KEY,
      pessoa_id TEXT NOT NULL,
      pessoa_nome TEXT NOT NULL DEFAULT '',
      data TEXT NOT NULL,
      inicio TEXT,
      fim TEXT,
      minutos INTEGER NOT NULL,
      extra_minutos INTEGER NOT NULL DEFAULT 0,
      extra_pct INTEGER NOT NULL DEFAULT 0,
      custo_cents INTEGER NOT NULL DEFAULT 0,
      processo_id TEXT,
      etapa_id TEXT,
      cliente_id TEXT,
      descricao TEXT NOT NULL DEFAULT '',
      origem TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'ok',
      cancelado_motivo TEXT NOT NULL DEFAULT '',
      criado_por TEXT NOT NULL DEFAULT '',
      criado_em TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_apont_pessoa ON apontamentos (pessoa_id, data);
    CREATE INDEX IF NOT EXISTS idx_apont_processo ON apontamentos (processo_id);
  `);
});

redeDb.exec(`
  CREATE TABLE IF NOT EXISTS rede_jornadas (
    user_id TEXT PRIMARY KEY,
    jornada_json TEXT,
    custo_hora_cents INTEGER,
    atualizado_em TEXT NOT NULL,
    atualizado_por TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS rede_cronometros (
    user_id TEXT PRIMARY KEY,
    unidade_id TEXT NOT NULL,
    inicio TEXT NOT NULL,
    processo_id TEXT,
    etapa_id TEXT,
    descricao TEXT NOT NULL DEFAULT ''
  );
`);

const erro = (status, msg) => Object.assign(new Error(msg), { statusCode: status });
const DIAS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MAX_CRONOMETRO_MIN = 16 * 60;
const diaDaSemana = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
const hhmm = (min) => `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}`;
const parse = (t, p) => {
  try {
    return t ? JSON.parse(t) : p;
  } catch {
    return p;
  }
};
export const fmtHoras = hhmm;

// ── jornada ──────────────────────────────────────────────────────────────
export function jornadaDe(userId) {
  const j = redeDb.prepare('SELECT * FROM rede_jornadas WHERE user_id = ?').get(userId);
  const propria = parse(j?.jornada_json, null);
  return {
    propria: Array.isArray(propria) && propria.length === 7 ? propria.map((m) => Math.max(0, Math.min(1440, Math.round(Number(m) || 0)))) : null,
    custoHoraCents: j?.custo_hora_cents ?? null,
  };
}

/** Minutos esperados da pessoa no dia (0 em dia sem jornada) e se é domingo/feriado. */
export function esperadoNoDia(userId, iso) {
  const j = jornadaDe(userId);
  const dow = diaDaSemana(iso);
  const feriado = feriadosNacionais(Number(iso.slice(0, 4))).has(iso);
  const especial = dow === 0 || feriado;
  let esperado;
  if (j.propria) esperado = feriado ? 0 : j.propria[dow];
  else esperado = ehDiaUtil(iso) ? Number(lerAjuste('horas.jornada_minutos')) : 0;
  return { esperado, especial, feriado };
}

export function salvarJornada(userId, { jornada, custo_hora_cents } = {}, autor = {}) {
  if (!redeDb.prepare('SELECT 1 FROM auth_users WHERE id = ?').get(userId)) throw erro(404, 'Pessoa não encontrada.');
  const atual = jornadaDe(userId);
  let j = atual.propria;
  if (jornada !== undefined) {
    if (jornada === null) j = null;
    else {
      if (!Array.isArray(jornada) || jornada.length !== 7) throw erro(400, 'A jornada tem os 7 dias (domingo a sábado), em minutos.');
      j = jornada.map((m) => Math.round(Number(m)));
      if (j.some((m) => !Number.isInteger(m) || m < 0 || m > 1440)) throw erro(400, 'Cada dia: de 0 a 24 horas.');
    }
  }
  let custo = atual.custoHoraCents;
  if (custo_hora_cents !== undefined) {
    custo = custo_hora_cents === null || custo_hora_cents === '' ? null : Math.round(Number(custo_hora_cents));
    if (custo !== null && (!Number.isInteger(custo) || custo < 0 || custo > 10_000_000)) throw erro(400, 'Custo da hora inválido.');
  }
  redeDb
    .prepare('INSERT INTO rede_jornadas (user_id, jornada_json, custo_hora_cents, atualizado_em, atualizado_por) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET jornada_json = excluded.jornada_json, custo_hora_cents = excluded.custo_hora_cents, atualizado_em = excluded.atualizado_em, atualizado_por = excluded.atualizado_por')
    .run(userId, j ? JSON.stringify(j) : null, custo, new Date().toISOString(), autor.autorNome || '');
  // Muda o custo das horas daqui para frente e do mês corrente (recalcula o mês).
  const hoje = localDate();
  for (let d = `${hoje.slice(0, 7)}-01`; d <= hoje; d = somarCorridos(d, 1)) recalcularDia(userId, d);
  return jornadaDe(userId);
}

// ── o motor: extras do dia, somando as unidades ──────────────────────────
export function recalcularDia(userId, data) {
  const lancs = [];
  for (const u of idsDasUnidadesAtivas()) {
    try {
      naUnidade(u, () => {
        for (const r of db.prepare("SELECT id, minutos, inicio, criado_em FROM apontamentos WHERE pessoa_id = ? AND data = ? AND status = 'ok'").all(userId, data)) lancs.push({ ...r, unidade: u });
      });
    } catch {}
  }
  if (!lancs.length) return { total: 0, extra: 0 };
  // Ordem do dia: pela hora de início; sem hora, pela ordem em que foi lançado.
  lancs.sort((a, b) => String(a.inicio || a.criado_em.slice(11, 16)).localeCompare(String(b.inicio || b.criado_em.slice(11, 16))) || a.criado_em.localeCompare(b.criado_em));
  const { esperado, especial } = esperadoNoDia(userId, data);
  const pct = Number(lerAjuste(especial ? 'horas.adicional_domingo_pct' : 'horas.adicional_pct'));
  const custoHora = Number(jornadaDe(userId).custoHoraCents || 0);
  let acumulado = 0;
  let extraTotal = 0;
  for (const l of lancs) {
    const normal = Math.max(0, Math.min(l.minutos, esperado - acumulado));
    const extra = l.minutos - normal;
    acumulado += l.minutos;
    extraTotal += extra;
    const custo = Math.round((custoHora * normal) / 60 + (custoHora * extra * (1 + pct / 100)) / 60);
    naUnidade(l.unidade, () => db.prepare('UPDATE apontamentos SET extra_minutos = ?, extra_pct = ?, custo_cents = ? WHERE id = ?').run(extra, extra ? pct : 0, custo, l.id));
  }
  return { total: acumulado, extra: extraTotal, esperado };
}

export function inicioDaSemana(iso = localDate()) {
  const dow = diaDaSemana(iso);
  return somarCorridos(iso, -((dow + 6) % 7)); // segunda
}

function conferirLimiteDaSemana(userId, nome, data) {
  const limite = Number(lerAjuste('horas.aviso_extra_semana_horas')) * 60;
  if (!limite) return;
  const ini = inicioDaSemana(data);
  const fim = somarCorridos(ini, 6);
  let extra = 0;
  for (const u of idsDasUnidadesAtivas()) {
    try {
      extra += naUnidade(u, () => db.prepare("SELECT COALESCE(SUM(extra_minutos), 0) v FROM apontamentos WHERE pessoa_id = ? AND data BETWEEN ? AND ? AND status = 'ok'").get(userId, ini, fim).v);
    } catch {}
  }
  if (extra > limite) criarAviso({ chave: `horas-extra:${userId}:${ini}`, tipo: 'horas_extras', titulo: `Horas extras: ${nome}`, texto: `${hhmm(extra)} de extras na semana de ${ini.split('-').reverse().join('/')} (limite ${hhmm(limite)}).`, responsavelId: null });
}

// ── lançamentos ──────────────────────────────────────────────────────────
function nomeDe(userId) {
  return redeDb.prepare('SELECT name FROM auth_users WHERE id = ?').get(userId)?.name || '';
}

function ligacao(processoId, etapaId) {
  if (!processoId) return { processo_id: null, etapa_id: null, cliente_id: null };
  const p = db.prepare('SELECT id, cliente_id FROM processos WHERE id = ?').get(String(processoId));
  if (!p) throw erro(400, 'Processo não encontrado.');
  if (etapaId && !db.prepare('SELECT 1 FROM processo_etapas WHERE id = ? AND processo_id = ?').get(String(etapaId), p.id)) throw erro(400, 'Essa etapa não é deste processo.');
  return { processo_id: p.id, etapa_id: etapaId ? String(etapaId) : null, cliente_id: p.cliente_id };
}

const minutosDe = (h) => {
  const m = String(h || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
};

/** A pessoa trabalha nesta unidade? (Horas de quem é de outra empresa não se lançam daqui.) */
function daUnidade(userId) {
  const p = redeDb.prepare('SELECT id, dono, ativo, role FROM auth_users WHERE id = ?').get(String(userId || ''));
  if (!p) return false;
  if (p.dono) return true;
  return unidadesPermitidas(p).includes(unidadeAtualId());
}

export function lancarHoras(userId, { data, minutos, inicio = null, fim = null, processo_id = null, etapa_id = null, descricao = '', origem = 'manual' } = {}, autor = {}) {
  if (!daUnidade(userId)) throw erro(403, 'Essa pessoa não trabalha nesta unidade.');
  if (!dataValida(data)) throw erro(400, 'Data inválida.');
  if (data > localDate()) throw erro(400, 'Não dá para lançar horas no futuro.');
  let min = minutos !== undefined && minutos !== null && minutos !== '' ? Math.round(Number(minutos)) : null;
  if (inicio && fim) {
    const a = minutosDe(inicio);
    const b = minutosDe(fim);
    if (a === null || b === null) throw erro(400, 'Hora no formato HH:MM.');
    if (b <= a) throw erro(400, 'O fim tem de ser depois do início (no mesmo dia).');
    min = b - a;
  } else if (inicio && minutosDe(inicio) === null) throw erro(400, 'Hora no formato HH:MM.');
  else if (fim) throw erro(400, 'Com a hora de fim, informe também a de início.');
  if (!Number.isInteger(min) || min < 1 || min > 1440) throw erro(400, 'Informe o tempo (de 1 minuto a 24 horas).');
  const jaNoDia = idsDasUnidadesAtivas().reduce((s, u) => {
    try {
      return s + naUnidade(u, () => db.prepare("SELECT COALESCE(SUM(minutos), 0) v FROM apontamentos WHERE pessoa_id = ? AND data = ? AND status = 'ok'").get(userId, data).v);
    } catch {
      return s;
    }
  }, 0);
  if (jaNoDia + min > 1440) throw erro(400, `Passa de 24 horas no dia (já tem ${hhmm(jaNoDia)}).`);
  const l = ligacao(processo_id, etapa_id);
  const id = uid('hr');
  db.prepare('INSERT INTO apontamentos (id, pessoa_id, pessoa_nome, data, inicio, fim, minutos, processo_id, etapa_id, cliente_id, descricao, origem, criado_por, criado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, userId, nomeDe(userId), data, inicio || null, fim || null, min, l.processo_id, l.etapa_id, l.cliente_id, String(descricao || '').slice(0, 500), origem, autor.autorNome || '', new Date().toISOString()
  );
  const r = recalcularDia(userId, data);
  conferirLimiteDaSemana(userId, nomeDe(userId), data);
  if (l.processo_id) {
    const p = db.prepare('SELECT numero, titulo FROM processos WHERE id = ?').get(l.processo_id);
    registrarEvento({ clienteId: l.cliente_id, entidade: { tipo: 'processo', id: l.processo_id }, tipo: 'horas.lancadas', resumo: `${p.numero} · ${hhmm(min)} de ${nomeDe(userId)}${descricao ? `: ${String(descricao).slice(0, 120)}` : ''}`, autor });
  }
  return { apontamento: formatar(db.prepare('SELECT * FROM apontamentos WHERE id = ?').get(id)), dia: r };
}

export function cancelarHoras(id, { motivo = '' } = {}, autor = {}, { podeDeOutros = false, userId = null } = {}) {
  const a = db.prepare('SELECT * FROM apontamentos WHERE id = ?').get(String(id || ''));
  if (!a) throw erro(404, 'Lançamento não encontrado.');
  if (a.status !== 'ok') throw erro(409, 'Já cancelado.');
  if (!podeDeOutros && a.pessoa_id !== userId) throw erro(403, 'Só quem lançou (ou o gestor) cancela.');
  const m = String(motivo || '').trim();
  if (!m) throw erro(400, 'Diga o motivo (fica guardado).');
  db.prepare("UPDATE apontamentos SET status = 'cancelado', cancelado_motivo = ?, extra_minutos = 0, custo_cents = 0 WHERE id = ?").run(m.slice(0, 300), a.id);
  recalcularDia(a.pessoa_id, a.data);
  if (a.processo_id) registrarEvento({ clienteId: a.cliente_id, entidade: { tipo: 'processo', id: a.processo_id }, tipo: 'horas.canceladas', resumo: `Horas canceladas: ${hhmm(a.minutos)} de ${a.pessoa_nome} (${a.data.split('-').reverse().join('/')})`, motivo: m, autor });
  return formatar(db.prepare('SELECT * FROM apontamentos WHERE id = ?').get(a.id));
}

// ── cronômetro (um por pessoa, em qualquer unidade) ─────────────────────
export function cronometroDe(userId) {
  const c = redeDb.prepare('SELECT * FROM rede_cronometros WHERE user_id = ?').get(userId);
  if (!c) return null;
  let processo = null;
  try {
    processo = c.processo_id ? naUnidade(c.unidade_id, () => db.prepare('SELECT p.id, p.numero, p.titulo, ct.name cliente FROM processos p LEFT JOIN contacts ct ON ct.id = p.cliente_id WHERE p.id = ?').get(c.processo_id)) : null;
  } catch {}
  return { inicio: c.inicio, unidadeId: c.unidade_id, processoId: c.processo_id, etapaId: c.etapa_id, descricao: c.descricao, processo: processo ? { ...processo } : null, minutos: Math.max(0, Math.floor((Date.now() - Date.parse(c.inicio)) / 60000)) };
}

export function iniciarCronometro(userId, { processo_id = null, etapa_id = null, descricao = '' } = {}, autor = {}) {
  ligacao(processo_id, etapa_id);
  const atual = redeDb.prepare('SELECT * FROM rede_cronometros WHERE user_id = ?').get(userId);
  if (atual) pararCronometro(userId, autor); // trocar de tarefa fecha o tempo anterior
  redeDb.prepare('INSERT INTO rede_cronometros (user_id, unidade_id, inicio, processo_id, etapa_id, descricao) VALUES (?, ?, ?, ?, ?, ?)').run(userId, unidadeAtualId() || 'principal', new Date().toISOString(), processo_id || null, etapa_id || null, String(descricao || '').slice(0, 500));
  return cronometroDe(userId);
}

export function pararCronometro(userId, autor = {}) {
  const c = redeDb.prepare('SELECT * FROM rede_cronometros WHERE user_id = ?').get(userId);
  if (!c) throw erro(409, 'Nenhum cronômetro rodando.');
  redeDb.prepare('DELETE FROM rede_cronometros WHERE user_id = ?').run(userId);
  const ini = new Date(c.inicio);
  let min = Math.round((Date.now() - ini.getTime()) / 60000);
  if (min < 1) return { apontamento: null, aviso: 'Menos de 1 minuto: não lancei.' };
  const capado = min > MAX_CRONOMETRO_MIN;
  if (capado) min = MAX_CRONOMETRO_MIN;
  const data = localDate(ini);
  const hora = (d) => d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
  // Passou da meia-noite: fica no dia em que começou, sem hora de fim (o dia não fecha).
  const fimMesmoDia = localDate(new Date(ini.getTime() + min * 60000)) === data;
  const r = naUnidade(c.unidade_id, () =>
    lancarHoras(userId, { data, minutos: Math.min(min, 1440 - minutosDe(hora(ini))), inicio: hora(ini), fim: fimMesmoDia ? hora(new Date(ini.getTime() + min * 60000)) : null, processo_id: c.processo_id, etapa_id: c.etapa_id, descricao: c.descricao, origem: 'cronometro' }, autor)
  );
  return { ...r, aviso: capado ? `O cronômetro ficou ligado mais de ${MAX_CRONOMETRO_MIN / 60}h: lancei ${MAX_CRONOMETRO_MIN / 60}h. Confira.` : null };
}

// ── leitura ──────────────────────────────────────────────────────────────
function formatar(a) {
  const p = a.processo_id ? db.prepare('SELECT numero, titulo FROM processos WHERE id = ?').get(a.processo_id) : null;
  const e = a.etapa_id ? db.prepare('SELECT nome FROM processo_etapas WHERE id = ?').get(a.etapa_id) : null;
  return {
    id: a.id,
    pessoaId: a.pessoa_id,
    pessoa: a.pessoa_nome,
    data: a.data,
    inicio: a.inicio,
    fim: a.fim,
    minutos: a.minutos,
    extraMinutos: a.extra_minutos,
    extraPct: a.extra_pct,
    custoCents: a.custo_cents,
    processo: p ? { id: a.processo_id, numero: p.numero, titulo: p.titulo } : null,
    etapa: e?.nome || null,
    clienteId: a.cliente_id,
    descricao: a.descricao,
    origem: a.origem,
    status: a.status,
    canceladoMotivo: a.cancelado_motivo,
  };
}

/** Semana (ou período) de uma pessoa: os dias, o esperado, o feito, as extras e os lançamentos. */
export function horasDaPessoa(userId, { de, ate, verCusto = false }) {
  const lista = db.prepare("SELECT * FROM apontamentos WHERE pessoa_id = ? AND data BETWEEN ? AND ? ORDER BY data DESC, COALESCE(inicio, substr(criado_em, 12, 5)) DESC").all(userId, de, ate).map(formatar);
  const dias = [];
  for (let d = de; d <= ate && dias.length < 62; d = somarCorridos(d, 1)) {
    const { esperado, especial, feriado } = esperadoNoDia(userId, d);
    const doDia = lista.filter((x) => x.data === d && x.status === 'ok');
    dias.push({ data: d, dia: DIAS[diaDaSemana(d)], esperado, feriado, especial, feito: doDia.reduce((s, x) => s + x.minutos, 0), extra: doDia.reduce((s, x) => s + x.extraMinutos, 0) });
  }
  const ok = lista.filter((x) => x.status === 'ok');
  const j = jornadaDe(userId);
  return {
    pessoaId: userId,
    pessoa: nomeDe(userId),
    de,
    ate,
    dias,
    totais: { feito: ok.reduce((s, x) => s + x.minutos, 0), extra: ok.reduce((s, x) => s + x.extraMinutos, 0), esperado: dias.reduce((s, d) => s + d.esperado, 0), ...(verCusto ? { custoCents: ok.reduce((s, x) => s + x.custoCents, 0) } : {}) },
    lancamentos: verCusto ? lista : lista.map(({ custoCents, ...x }) => (void custoCents, x)),
    jornada: { propria: j.propria, padraoMinutos: Number(lerAjuste('horas.jornada_minutos')), ...(verCusto ? { custoHoraCents: j.custoHoraCents } : {}) },
    nota: 'Extras somam as horas desta pessoa em todas as unidades; aqui aparecem só os lançamentos desta unidade.',
  };
}

export function horasDoProcesso(processoId, { verCusto = false } = {}) {
  const lista = db.prepare('SELECT * FROM apontamentos WHERE processo_id = ? ORDER BY data DESC, criado_em DESC LIMIT 300').all(processoId).map(formatar);
  const ok = lista.filter((x) => x.status === 'ok');
  const porPessoa = new Map();
  for (const x of ok) {
    const p = porPessoa.get(x.pessoaId) || { pessoa: x.pessoa, minutos: 0, extra: 0, custoCents: 0 };
    p.minutos += x.minutos;
    p.extra += x.extraMinutos;
    p.custoCents += x.custoCents;
    porPessoa.set(x.pessoaId, p);
  }
  const tira = (o) => {
    if (verCusto) return o;
    const { custoCents, ...r } = o;
    void custoCents;
    return r;
  };
  return {
    totais: tira({ minutos: ok.reduce((s, x) => s + x.minutos, 0), extra: ok.reduce((s, x) => s + x.extraMinutos, 0), custoCents: ok.reduce((s, x) => s + x.custoCents, 0) }),
    porPessoa: [...porPessoa.values()].map(tira),
    lancamentos: lista.map(tira),
  };
}

/** Para a Central: horas e extras da semana por pessoa nesta unidade. */
export function horasDaSemanaPorPessoa(iso = localDate()) {
  const ini = inicioDaSemana(iso);
  return db
    .prepare("SELECT pessoa_id, MAX(pessoa_nome) pessoa_nome, SUM(minutos) minutos, SUM(extra_minutos) extra, SUM(custo_cents) custo FROM apontamentos WHERE status = 'ok' AND data BETWEEN ? AND ? GROUP BY pessoa_id")
    .all(ini, somarCorridos(ini, 6))
    .map((r) => ({ id: r.pessoa_id, nome: r.pessoa_nome, minutos: r.minutos, extra: r.extra, custoCents: r.custo }));
}

// ── rotas ────────────────────────────────────────────────────────────────
function ehGestorDeHoras(req) {
  if (req.authType !== 'session' || ehDono(req.authUser)) return true;
  return temEspecial(req.permissoes, 'gerenciar_equipe') || pode(req.permissoes, 'financeiro', 'ver');
}
function equipeDaUnidade() {
  const u = unidadeAtualId();
  return redeDb
    .prepare('SELECT id, name, dono FROM auth_users WHERE ativo = 1 ORDER BY name')
    .all()
    .filter((x) => x.dono || pode(permissoesNaUnidade(x.id, u), 'processos', 'ver'))
    .map((x) => ({ id: x.id, nome: x.name }));
}

export function registerHorasRoutes(app) {
  const responder = (res, fn, status = 200) => {
    try {
      res.status(status).json(fn());
    } catch (e) {
      res.status(e.statusCode || 500).json({ error: e.message || 'Falha nas horas.' });
    }
  };
  const eu = (req) => {
    if (req.authType !== 'session' || !req.authUser?.id) throw erro(403, 'Horas são de quem está logado.');
    return req.authUser.id;
  };
  // Quem lança: a própria pessoa; o gestor pode lançar por outra (pessoa_id).
  const alvo = (req, pedido) => {
    const id = eu(req);
    if (!pedido || pedido === id) return id;
    if (!ehGestorDeHoras(req)) throw erro(403, 'Só o gestor vê e lança horas de outra pessoa.');
    if (!daUnidade(pedido)) throw erro(403, 'Essa pessoa não trabalha nesta unidade.');
    return String(pedido);
  };

  app.get('/api/horas', (req, res) =>
    responder(res, () => {
      const pessoa = alvo(req, req.query.pessoa ? String(req.query.pessoa) : null);
      const de = dataValida(String(req.query.de || '')) ? String(req.query.de) : inicioDaSemana();
      const ate = dataValida(String(req.query.ate || '')) ? String(req.query.ate) : somarCorridos(de, 6);
      if (ate < de || somarCorridos(de, 62) < ate) throw erro(400, 'Período de até 62 dias.');
      const gestor = ehGestorDeHoras(req);
      return { ...horasDaPessoa(pessoa, { de, ate, verCusto: gestor }), gestor, equipe: gestor ? equipeDaUnidade() : [], cronometro: cronometroDe(pessoa) };
    })
  );
  app.post('/api/horas', (req, res) => responder(res, () => lancarHoras(alvo(req, req.body?.pessoa_id), req.body || {}, autorDaRequisicao(req)), 201));
  app.post('/api/horas/:id/cancelar', (req, res) => responder(res, () => cancelarHoras(req.params.id, req.body || {}, autorDaRequisicao(req), { podeDeOutros: ehGestorDeHoras(req), userId: eu(req) })));
  app.get('/api/horas/cronometro', (req, res) => responder(res, () => ({ cronometro: cronometroDe(eu(req)) })));
  app.post('/api/horas/cronometro/iniciar', (req, res) => responder(res, () => ({ cronometro: iniciarCronometro(eu(req), req.body || {}, autorDaRequisicao(req)) })));
  app.post('/api/horas/cronometro/parar', (req, res) => responder(res, () => pararCronometro(eu(req), autorDaRequisicao(req))));
  app.get('/api/horas/jornada/:pessoa', (req, res) =>
    responder(res, () => {
      if (!ehGestorDeHoras(req)) throw erro(403, 'Só o gestor vê a jornada e o custo da hora.');
      if (!daUnidade(req.params.pessoa)) throw erro(403, 'Essa pessoa não trabalha nesta unidade.');
      return { ...jornadaDe(req.params.pessoa), padraoMinutos: Number(lerAjuste('horas.jornada_minutos')) };
    })
  );
  app.put('/api/horas/jornada/:pessoa', (req, res) =>
    responder(res, () => {
      if (!ehGestorDeHoras(req)) throw erro(403, 'Só o gestor muda a jornada e o custo da hora.');
      if (!daUnidade(req.params.pessoa)) throw erro(403, 'Essa pessoa não trabalha nesta unidade.');
      return salvarJornada(req.params.pessoa, req.body || {}, autorDaRequisicao(req));
    })
  );
  app.get('/api/processos/:id/horas', (req, res) => responder(res, () => horasDoProcesso(req.params.id, { verCusto: ehGestorDeHoras(req) })));
}
