// Rotas da rede: empresas, unidades, troca de unidade e acessos das pessoas.
// Tudo aqui mexe no rede.sqlite. Os dados de negócio continuam no banco de cada unidade.
import { USA_POSTGRES } from './banco.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, getSetting, naUnidade, setSetting, uid, unidadeAtualId } from './db.mjs';
import { permissoesNaUnidade, temEspecial } from './permissoes.mjs';
import { pararUnidade, retomarNumerosDaUnidade } from './wa-numeros.mjs';
import { catalogoParaUnidadeNova } from './catalogo-empresa.mjs';
import {
  COOKIE_UNIDADE,
  ID_UNIDADE_PRINCIPAL,
  bancoDaUnidade,
  ehDono,
  fecharBancoDaUnidade,
  obterUnidade,
  redeDb,
  unidadesPermitidas,
} from './rede.mjs';

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
const COR = /^#[0-9a-fA-F]{6}$/;

function agora() {
  return new Date().toISOString();
}

function texto(v, max = 120) {
  return String(v ?? '').trim().slice(0, max);
}

function numeroOuNulo(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function exigirDono(req, res) {
  if (req.authType === 'session' && ehDono(req.authUser)) return true;
  res.status(403).json({ error: 'Só o dono da rede pode fazer isso.', code: 'SO_DONO' });
  return false;
}

function cookieUnidade(req, res, unidadeId) {
  const https = Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https'));
  const partes = [`${COOKIE_UNIDADE}=${encodeURIComponent(unidadeId)}`, 'Path=/', 'SameSite=Lax', `Max-Age=${60 * 60 * 24 * 365}`];
  if (https) partes.push('Secure');
  res.append('Set-Cookie', partes.join('; '));
}

function formatarUnidade(u) {
  return {
    id: u.id,
    empresaId: u.empresa_id,
    nome: u.nome,
    principal: Boolean(u.principal),
    cep: u.cep,
    endereco: u.endereco,
    cidade: u.cidade,
    uf: u.uf,
    lat: u.lat,
    lng: u.lng,
    raioKm: u.raio_km,
    gestorUserId: u.gestor_user_id,
    status: u.status,
    criadoEm: u.criado_em,
  };
}

function formatarEmpresa(e) {
  return { id: e.id, nome: e.nome, segmento: e.segmento, cor: e.cor, icone: e.icone, status: e.status, criadoEm: e.criado_em };
}

function dadosDeEndereco(body = {}) {
  const uf = texto(body.uf, 2).toUpperCase();
  return {
    cep: texto(body.cep, 9).replace(/\D/g, '').slice(0, 8),
    endereco: texto(body.endereco, 240),
    cidade: texto(body.cidade, 120),
    uf: UFS.has(uf) ? uf : '',
    lat: numeroOuNulo(body.lat),
    lng: numeroOuNulo(body.lng),
    raioKm: Math.max(0.5, Math.min(500, numeroOuNulo(body.raioKm) ?? 10)),
  };
}

// Configurações que dá para levar de uma unidade para outra. Nada de senha,
// token, chave de API ou conexão: cada unidade conecta as próprias.
const CONFIG_COPIAVEL = [
  'active_packs',
  'commercial_stages',
  'operational_stages',
  'company_profile',
  'workspace_profile',
  'guardrails_config',
  'voice_config',
  'auto_reply_rules',
  'auto_learn_config',
  'catalog_settings',
  'consult_ai_preference',
];

function lerConfiguracaoDaUnidade(unidadeId) {
  return naUnidade(unidadeId, () => {
    const settings = {};
    for (const k of CONFIG_COPIAVEL) {
      const v = getSetting(k, undefined);
      if (v !== undefined) settings[k] = v;
    }
    const ai = getSetting('ai_config', null);
    if (ai && typeof ai === 'object') settings.ai_config = { ...ai, apiKey: '' };
    return {
      settings,
      agents: db.prepare('SELECT * FROM agents').all(),
      workflows: db.prepare('SELECT * FROM workflows').all(),
      templates: tabelaExiste('document_templates') ? db.prepare('SELECT * FROM document_templates').all() : [],
    };
  });
}

function tabelaExiste(nome) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(nome));
}

function substituirLinhas(tabela, linhas) {
  if (!linhas.length || !tabelaExiste(tabela)) return;
  const colunasDestino = new Set(db.prepare(`PRAGMA table_info(${tabela})`).all().map((c) => c.name));
  db.prepare(`DELETE FROM ${tabela}`).run();
  for (const l of linhas) {
    const cols = Object.keys(l).filter((c) => colunasDestino.has(c));
    db.prepare(`INSERT OR REPLACE INTO ${tabela} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => l[c]));
  }
}

function aplicarConfiguracao(unidadeId, copia, nomeDaUnidade) {
  naUnidade(unidadeId, () => {
    db.exec('BEGIN');
    try {
      for (const [k, v] of Object.entries(copia.settings)) setSetting(k, v);
      substituirLinhas('agents', copia.agents);
      substituirLinhas('workflows', copia.workflows);
      substituirLinhas('document_templates', copia.templates);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const ws = getSetting('workspace_profile', {}) || {};
    setSetting('workspace_profile', { ...ws, unitName: nomeDaUnidade });
  });
}

function criarUnidade({ empresaId, nome, endereco, copiarDe }) {
  const t = agora();
  const id = uid('uni');
  redeDb
    .prepare(
      `INSERT INTO rede_unidades (id, empresa_id, nome, principal, arquivo, cep, endereco, cidade, uf, lat, lng, raio_km, criado_em, atualizado_em)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, empresaId, nome, `${id}.sqlite`, endereco.cep, endereco.endereco, endereco.cidade, endereco.uf, endereco.lat, endereco.lng, endereco.raioKm, t, t);
  try {
    bancoDaUnidade(id); // cria o arquivo com o esquema completo e os dados iniciais
    if (copiarDe) aplicarConfiguracao(id, lerConfiguracaoDaUnidade(copiarDe), nome);
  } catch (err) {
    fecharBancoDaUnidade(id);
    redeDb.prepare('DELETE FROM rede_unidades WHERE id = ?').run(id);
    throw err;
  }
  return obterUnidade(id);
}

function arvoreDaRede(user) {
  const permitidas = new Set(unidadesPermitidas(user));
  const dono = ehDono(user);
  const empresas = redeDb.prepare('SELECT * FROM rede_empresas ORDER BY nome').all();
  const unidades = redeDb.prepare('SELECT * FROM rede_unidades ORDER BY principal DESC, nome').all();
  return empresas
    .map((e) => ({
      ...formatarEmpresa(e),
      unidades: unidades.filter((u) => u.empresa_id === e.id && (dono || permitidas.has(u.id))).map(formatarUnidade),
    }))
    .filter((e) => dono || e.unidades.length);
}

export function registerRedeRoutes(app) {
  app.get('/api/rede', (req, res) => {
    if (req.authType !== 'session') return res.status(403).json({ error: 'Disponível só para quem está logado.' });
    const unidade = obterUnidade(req.unidadeId);
    res.json({
      ok: true,
      dono: ehDono(req.authUser),
      unidadeAtual: unidade ? formatarUnidade(unidade) : null,
      empresaAtual: unidade ? formatarEmpresa(redeDb.prepare('SELECT * FROM rede_empresas WHERE id = ?').get(unidade.empresa_id)) : null,
      empresas: arvoreDaRede(req.authUser),
    });
  });

  app.post('/api/rede/unidade-atual', (req, res) => {
    const unidadeId = texto(req.body?.unidadeId, 80);
    if (!unidadesPermitidas(req.authUser).includes(unidadeId)) {
      return res.status(403).json({ error: 'Você não tem acesso a esta unidade.', code: 'UNIDADE_SEM_ACESSO' });
    }
    cookieUnidade(req, res, unidadeId);
    res.json({ ok: true, unidade: formatarUnidade(obterUnidade(unidadeId)) });
  });

  // ─── Empresas ──────────────────────────────────────────────────────────
  app.post('/api/rede/empresas', (req, res) => {
    if (!exigirDono(req, res)) return;
    const nome = texto(req.body?.nome);
    if (nome.length < 2) return res.status(400).json({ error: 'Dê um nome para a empresa.' });
    const cor = COR.test(String(req.body?.cor || '')) ? req.body.cor : '#22c55e';
    const t = agora();
    const empresaId = uid('emp');
    redeDb
      .prepare('INSERT INTO rede_empresas (id, nome, segmento, cor, icone, criado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(empresaId, nome, texto(req.body?.segmento), cor, texto(req.body?.icone, 40) || 'building-2', t, t);
    // Toda empresa nasce com a primeira unidade, para já poder ser aberta.
    let unidade;
    try {
      unidade = criarUnidade({
        empresaId,
        nome: texto(req.body?.unidade?.nome) || 'Matriz',
        endereco: dadosDeEndereco(req.body?.unidade || {}),
        copiarDe: null,
      });
    } catch (err) {
      redeDb.prepare('DELETE FROM rede_empresas WHERE id = ?').run(empresaId);
      throw err;
    }
    res.json({ ok: true, empresa: formatarEmpresa(redeDb.prepare('SELECT * FROM rede_empresas WHERE id = ?').get(empresaId)), unidade: formatarUnidade(unidade) });
  });

  app.patch('/api/rede/empresas/:id', (req, res) => {
    if (!exigirDono(req, res)) return;
    const e = redeDb.prepare('SELECT * FROM rede_empresas WHERE id = ?').get(req.params.id);
    if (!e) return res.status(404).json({ error: 'Empresa não encontrada.' });
    const nome = req.body?.nome !== undefined ? texto(req.body.nome) : e.nome;
    if (nome.length < 2) return res.status(400).json({ error: 'Dê um nome para a empresa.' });
    const cor = req.body?.cor !== undefined && COR.test(String(req.body.cor)) ? req.body.cor : e.cor;
    const segmento = req.body?.segmento !== undefined ? texto(req.body.segmento) : e.segmento;
    const icone = req.body?.icone !== undefined ? texto(req.body.icone, 40) || e.icone : e.icone;
    redeDb.prepare('UPDATE rede_empresas SET nome = ?, segmento = ?, cor = ?, icone = ?, atualizado_em = ? WHERE id = ?').run(nome, segmento, cor, icone, agora(), e.id);
    res.json({ ok: true, empresa: formatarEmpresa(redeDb.prepare('SELECT * FROM rede_empresas WHERE id = ?').get(e.id)) });
  });

  // ─── Unidades ──────────────────────────────────────────────────────────
  app.post('/api/rede/unidades', (req, res) => {
    if (!exigirDono(req, res)) return;
    const empresa = redeDb.prepare("SELECT * FROM rede_empresas WHERE id = ? AND status = 'ativa'").get(texto(req.body?.empresaId, 80));
    if (!empresa) return res.status(404).json({ error: 'Empresa não encontrada.' });
    const nome = texto(req.body?.nome);
    if (nome.length < 2) return res.status(400).json({ error: 'Dê um nome para a unidade.' });
    const copiarDe = texto(req.body?.copiarDe, 80);
    if (copiarDe) {
      const origem = obterUnidade(copiarDe);
      if (!origem || origem.status !== 'ativa') return res.status(404).json({ error: 'A unidade para copiar a configuração não existe.' });
    }
    const unidade = criarUnidade({ empresaId: empresa.id, nome, endereco: dadosDeEndereco(req.body || {}), copiarDe: copiarDe || null });
    // A unidade nova já nasce com o catálogo da empresa (se houver).
    catalogoParaUnidadeNova(unidade.id);
    res.json({ ok: true, unidade: formatarUnidade(unidade) });
  });

  app.patch('/api/rede/unidades/:id', (req, res) => {
    if (!exigirDono(req, res)) return;
    const u = obterUnidade(req.params.id);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    const nome = req.body?.nome !== undefined ? texto(req.body.nome) : u.nome;
    if (nome.length < 2) return res.status(400).json({ error: 'Dê um nome para a unidade.' });
    const atual = { cep: u.cep, endereco: u.endereco, cidade: u.cidade, uf: u.uf, lat: u.lat, lng: u.lng, raioKm: u.raio_km };
    const end = { ...atual, ...Object.fromEntries(Object.entries(dadosDeEndereco({ ...atual, ...req.body })).filter(([k]) => req.body?.[k] !== undefined)) };
    let gestor = u.gestor_user_id;
    if (req.body?.gestorUserId !== undefined) {
      gestor = texto(req.body.gestorUserId, 80) || null;
      if (gestor && !redeDb.prepare('SELECT 1 FROM auth_users WHERE id = ?').get(gestor)) return res.status(404).json({ error: 'Pessoa não encontrada.' });
    }
    redeDb
      .prepare('UPDATE rede_unidades SET nome = ?, cep = ?, endereco = ?, cidade = ?, uf = ?, lat = ?, lng = ?, raio_km = ?, gestor_user_id = ?, atualizado_em = ? WHERE id = ?')
      .run(nome, end.cep, end.endereco, end.cidade, end.uf, end.lat, end.lng, end.raioKm, gestor, agora(), u.id);
    res.json({ ok: true, unidade: formatarUnidade(obterUnidade(u.id)) });
  });

  // ─── Ajustes da unidade (R5): o gestor da unidade cuida do endereço e da meta dela ──
  const unidadeAberta = (req) => obterUnidade(req.unidadeId || req.contextoUnidade?.unidadeId || unidadeAtualId());
  const podeAjustarUnidade = (req, u) =>
    req.authType === 'session' && Boolean(req.authUser) && Boolean(u) && (ehDono(req.authUser) || (unidadesPermitidas(req.authUser).includes(u.id) && temEspecial(permissoesNaUnidade(req.authUser.id, u.id), 'gerenciar_equipe')));
  const ajustesDaUnidade = (req, u) => ({
    // A meta em R$ só para quem cuida da unidade (o cargo pode não ver valores).
    unidade: { ...formatarUnidade(u), metaMes: podeAjustarUnidade(req, u) ? Number(u.meta_mes) || 0 : null },
    empresa: redeDb.prepare('SELECT nome FROM rede_empresas WHERE id = ?').get(u.empresa_id)?.nome || '',
    podeEditar: podeAjustarUnidade(req, u) && !req.verComoPor,
    podeRenomear: req.authType === 'session' && ehDono(req.authUser) && !req.verComoPor,
  });
  app.get('/api/rede/unidade-atual/ajustes', (req, res) => {
    if (req.authType !== 'session' || !req.authUser) return res.status(403).json({ error: 'Disponível só para quem está logado.' });
    const u = unidadeAberta(req);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    res.json({ ok: true, ...ajustesDaUnidade(req, u) });
  });
  app.patch('/api/rede/unidade-atual/ajustes', (req, res) => {
    const u = unidadeAberta(req);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    if (!podeAjustarUnidade(req, u)) return res.status(403).json({ error: 'Só o dono ou o gestor desta unidade muda os ajustes dela.', code: 'SEM_PERMISSAO' });
    const b = req.body || {};
    let nome = u.nome;
    if (b.nome !== undefined && texto(b.nome) !== u.nome) {
      if (!ehDono(req.authUser)) return res.status(403).json({ error: 'Só o dono muda o nome da unidade.' });
      nome = texto(b.nome);
      if (nome.length < 2) return res.status(400).json({ error: 'Dê um nome para a unidade.' });
    }
    const atual = { cep: u.cep, endereco: u.endereco, cidade: u.cidade, uf: u.uf, lat: u.lat, lng: u.lng, raioKm: u.raio_km };
    const mudouLugar = ['cep', 'endereco', 'cidade', 'uf'].some((k) => b[k] !== undefined && String(b[k] ?? '') !== String(atual[k] ?? ''));
    const end = { ...atual, ...Object.fromEntries(Object.entries(dadosDeEndereco({ ...atual, ...b })).filter(([k]) => b[k] !== undefined)) };
    // Endereço novo sem coordenada nova: a coordenada antiga não vale mais (o mapa busca de novo).
    if (mudouLugar && b.lat === undefined) {
      end.lat = null;
      end.lng = null;
    }
    let meta = u.meta_mes;
    if (b.metaMes !== undefined) {
      const v = Number(b.metaMes);
      if (!Number.isFinite(v) || v < 0 || v > 1e10) return res.status(400).json({ error: 'Meta inválida.' });
      meta = v || null;
    }
    redeDb
      .prepare('UPDATE rede_unidades SET nome = ?, cep = ?, endereco = ?, cidade = ?, uf = ?, lat = ?, lng = ?, raio_km = ?, meta_mes = ?, atualizado_em = ? WHERE id = ?')
      .run(nome, end.cep, end.endereco, end.cidade, end.uf, end.lat, end.lng, end.raioKm, meta, agora(), u.id);
    res.json({ ok: true, ...ajustesDaUnidade(req, obterUnidade(u.id)) });
  });

  app.post('/api/rede/unidades/:id/arquivar', async (req, res) => {
    if (!exigirDono(req, res)) return;
    const u = obterUnidade(req.params.id);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    if (u.principal) return res.status(400).json({ error: 'A unidade principal não pode ser arquivada.' });
    // Arquivar não apaga nada: o banco fica guardado e a unidade pode voltar.
    redeDb.prepare("UPDATE rede_unidades SET status = 'arquivada', atualizado_em = ? WHERE id = ?").run(agora(), u.id);
    // Os números da unidade saem do ar (a sessão fica guardada para quando ela voltar).
    await pararUnidade(u.id);
    fecharBancoDaUnidade(u.id);
    res.json({ ok: true });
  });

  app.post('/api/rede/unidades/:id/reativar', (req, res) => {
    if (!exigirDono(req, res)) return;
    const u = obterUnidade(req.params.id);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    redeDb.prepare("UPDATE rede_unidades SET status = 'ativa', atualizado_em = ? WHERE id = ?").run(agora(), u.id);
    if (process.env.NODE_ENV !== 'test') retomarNumerosDaUnidade(u.id);
    catalogoParaUnidadeNova(u.id);
    res.json({ ok: true, unidade: formatarUnidade(obterUnidade(u.id)) });
  });

  // Cópia do banco da unidade (SQLite), para backup ou para entregar os dados (LGPD).
  app.get('/api/rede/unidades/:id/exportar', (req, res) => {
    if (!exigirDono(req, res)) return;
    const u = obterUnidade(req.params.id);
    if (!u) return res.status(404).json({ error: 'Unidade não encontrada.' });
    const destino = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zapflow-unidade-')), `${u.id}.sqlite`);
    const conn = bancoDaUnidade(u.id);
    if (USA_POSTGRES) conn.copiarParaSqlite(destino);
    else conn.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
    const nomeArquivo = `zapflow-${u.nome.normalize('NFD').replace(/[^\w-]+/g, '-').toLowerCase()}-${new Date().toISOString().slice(0, 10)}.sqlite`;
    res.download(destino, nomeArquivo, () => fs.rm(path.dirname(destino), { recursive: true, force: true }, () => {}));
  });
}

export { ID_UNIDADE_PRINCIPAL };
