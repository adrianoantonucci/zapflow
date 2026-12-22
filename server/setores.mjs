// Setores do atendimento (no espírito do Pulso): Recepção, Vendas, Financeiro…
//
// - Cada unidade tem os próprios setores, cada um com as pessoas que atendem nele.
// - Conversa aberta = cliente falou nos últimos 7 dias e ninguém finalizou depois disso.
//   Se o cliente volta a escrever depois de finalizada, ela reabre sozinha.
// - Na fila = aberta sem atendente; em atendimento = aberta com atendente;
//   esperando = aberta e quem falou por último foi o cliente.
// - Quem não vê as conversas de todos só pega da fila as conversas sem setor,
//   as de setor sem ninguém fixo e as dos setores em que está.
// - Online = disponível e com o ZapFlow aberto no último minuto e meio.
import { db, getSetting, inicioDoDiaLocal, naUnidade, setSetting, uid, unidadeAtualId } from './db.mjs';
import { aoChegarMensagemDeCliente } from './inbound.mjs';
import { redeDb, obterUnidade, unidadesPermitidas } from './rede.mjs';
import { permissoesNaUnidade, pode, temEspecial } from './permissoes.mjs';
import { listarNumeros, formatarNumero } from './wa-numeros.mjs';
import { unidadeFormatada } from './mapa.mjs';

const agora = () => new Date().toISOString();
const ONLINE_MS = 90_000;
const JANELA_DIAS = 7;
export const CORES_SETOR = ['#16a34a', '#2563eb', '#ea580c', '#ca8a04', '#9333ea', '#0891b2', '#db2777', '#64748b'];

db.exec(`
  CREATE TABLE IF NOT EXISTS wa_setores (
    id TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    cor TEXT NOT NULL DEFAULT '#64748b',
    ordem INTEGER NOT NULL DEFAULT 0,
    criado_em TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS wa_setor_membros (
    setor_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (setor_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS wa_presenca (
    user_id TEXT PRIMARY KEY,
    disponivel INTEGER NOT NULL DEFAULT 1,
    visto_em TEXT NOT NULL
  );
`);
try {
  db.exec('ALTER TABLE wa_presenca ADD COLUMN ultima_entrega TEXT');
} catch {}
for (const col of ['setor_id TEXT', 'finalizada_em TEXT']) {
  try {
    db.exec(`ALTER TABLE contacts ADD COLUMN ${col}`);
  } catch {}
}

function ehDono(userId) {
  return Boolean(redeDb.prepare('SELECT dono FROM auth_users WHERE id = ?').get(userId)?.dono);
}

/** Pessoas que podem atender nesta unidade (ativas, com acesso a Conversas). */
export function atendentesDaUnidade(unidadeId) {
  return redeDb
    .prepare('SELECT id, name, dono FROM auth_users WHERE ativo = 1 ORDER BY name')
    .all()
    .filter((u) => u.dono || pode(permissoesNaUnidade(u.id, unidadeId), 'conversas', 'ver'))
    .map((u) => ({ id: u.id, nome: u.name }));
}

export function listarSetores() {
  const membros = db.prepare('SELECT setor_id, user_id FROM wa_setor_membros').all();
  return db
    .prepare('SELECT * FROM wa_setores ORDER BY ordem, criado_em')
    .all()
    .map((s) => ({ id: s.id, nome: s.nome, cor: s.cor, membros: membros.filter((m) => m.setor_id === s.id).map((m) => m.user_id) }));
}

/** O setor da conversa deixa esta pessoa pegá-la da fila? */
export function setorLiberaPara(setorId, userId) {
  if (!setorId) return true;
  const membros = db.prepare('SELECT user_id FROM wa_setor_membros WHERE setor_id = ?').all(setorId).map((m) => m.user_id);
  return membros.length === 0 || membros.includes(userId);
}

function marcarVisto(userId) {
  if (!userId) return;
  db.prepare('INSERT INTO wa_presenca (user_id, disponivel, visto_em) VALUES (?, 1, ?) ON CONFLICT(user_id) DO UPDATE SET visto_em = excluded.visto_em').run(userId, agora());
}

function presencas() {
  const limite = Date.now() - ONLINE_MS;
  return Object.fromEntries(
    db
      .prepare('SELECT user_id, disponivel, visto_em FROM wa_presenca')
      .all()
      .map((p) => [p.user_id, { disponivel: Boolean(p.disponivel), online: Boolean(p.disponivel) && Date.parse(p.visto_em) >= limite }])
  );
}

/** Conversas abertas da unidade, com quem falou por último. */
function conversasAbertas() {
  const desde = new Date(Date.now() - JANELA_DIAS * 86400_000).toISOString();
  return db
    .prepare(
      `SELECT c.id, c.name, c.atendente_id, c.atendente_nome, c.setor_id, c.finalizada_em, m.sender, m.body, m.created_at,
              (SELECT MAX(created_at) FROM messages WHERE contact_id = c.id AND sender = 'client') ult_cliente
       FROM contacts c
       JOIN (SELECT contact_id, MAX(created_at) ult FROM messages GROUP BY contact_id) x ON x.contact_id = c.id
       JOIN messages m ON m.contact_id = c.id AND m.created_at = x.ult
       WHERE x.ult >= ?
       GROUP BY c.id, m.sender, m.body, m.created_at`
    )
    .all(desde)
    .filter((c) => c.ult_cliente && (!c.finalizada_em || c.ult_cliente > c.finalizada_em));
}

// ─── Distribuição automática ────────────────────────────────────────────────
// Conversa nova (ou que voltou) vai para quem do setor está online e com menos
// conversas abertas. Ninguém online: fica na fila e sai assim que alguém ficar
// disponível. O dono só recebe se estiver marcado no setor.
export const DISTRIBUICAO_PADRAO = { ligada: false, limite: 0, voltaParaQuem: true };
export function lerDistribuicao() {
  const c = getSetting('atendimento_distribuicao', {}) || {};
  return {
    ligada: Boolean(c.ligada),
    limite: Math.max(0, Math.min(99, Math.floor(Number(c.limite) || 0))),
    voltaParaQuem: c.voltaParaQuem !== false,
  };
}

// Mensagem de encerramento: ao finalizar um atendimento, o cliente recebe um recado.
// {nome} vira o primeiro nome do cliente e {atendente} o de quem atendeu.
export const ENCERRAMENTO_PADRAO_TEXTO = 'Obrigado pelo contato, {nome}! Seu atendimento foi finalizado. Se precisar de algo, é só mandar mensagem aqui.';
export function lerEncerramento() {
  const c = getSetting('atendimento_encerramento', {}) || {};
  const texto = String(c.texto ?? '').trim();
  return { ligada: Boolean(c.ligada), texto: texto || ENCERRAMENTO_PADRAO_TEXTO };
}
export function textoDeEncerramento(modelo, { cliente = '', atendente = '' } = {}) {
  const primeiro = (n) => String(n || '').trim().split(/\s+/)[0] || '';
  return String(modelo)
    .replace(/\{nome\}/g, primeiro(cliente))
    .replace(/\{atendente\}/g, primeiro(atendente))
    .replace(/,\s*!/g, '!')
    .replace(/\s+([!?.,])/g, '$1')
    .trim();
}

function abertasPorPessoa(abertas) {
  const n = {};
  for (const c of abertas) if (c.atendente_id) n[c.atendente_id] = (n[c.atendente_id] || 0) + 1;
  return n;
}

/** Quem pode receber agora uma conversa deste setor, do menos ocupado para o mais. */
function candidatos(setorId, cfg, carga) {
  const unidadeId = unidadeAtualId();
  const pres = presencas();
  const entregas = Object.fromEntries(db.prepare('SELECT user_id, ultima_entrega FROM wa_presenca').all().map((p) => [p.user_id, p.ultima_entrega || '']));
  const membros = setorId ? db.prepare('SELECT user_id FROM wa_setor_membros WHERE setor_id = ?').all(setorId).map((m) => m.user_id) : [];
  return atendentesDaUnidade(unidadeId)
    .filter((p) => (membros.length ? membros.includes(p.id) : !ehDono(p.id)))
    .filter((p) => pres[p.id]?.online)
    .filter((p) => !cfg.limite || (carga[p.id] || 0) < cfg.limite)
    .sort((a, b) => (carga[a.id] || 0) - (carga[b.id] || 0) || entregas[a.id].localeCompare(entregas[b.id]));
}

function entregar(contatoId, pessoa) {
  const t = agora();
  db.prepare('UPDATE contacts SET atendente_id = ?, atendente_nome = ?, atendente_em = ? WHERE id = ?').run(pessoa.id, pessoa.nome, t, contatoId);
  db.prepare('INSERT INTO wa_presenca (user_id, disponivel, visto_em, ultima_entrega) VALUES (?, 1, ?, ?) ON CONFLICT(user_id) DO UPDATE SET ultima_entrega = excluded.ultima_entrega').run(pessoa.id, t, t);
}

/** Chegou mensagem do cliente: decide com quem a conversa fica. */
export function distribuirConversa(contatoId) {
  const cfg = lerDistribuicao();
  if (!cfg.ligada) return null;
  const c = db.prepare('SELECT id, atendente_id, setor_id, finalizada_em FROM contacts WHERE id = ?').get(contatoId);
  if (!c) return null;
  const pres = presencas();
  if (c.atendente_id) {
    // Conversa em andamento: continua com quem atende.
    if (!c.finalizada_em) return c.atendente_id;
    // Cliente voltou depois de finalizada: volta para quem atendia, se estiver online.
    if (cfg.voltaParaQuem && pres[c.atendente_id]?.online) {
      db.prepare('UPDATE contacts SET finalizada_em = NULL WHERE id = ?').run(c.id);
      return c.atendente_id;
    }
    db.prepare('UPDATE contacts SET atendente_id = NULL, atendente_nome = NULL, atendente_em = NULL WHERE id = ?').run(c.id);
  }
  if (c.finalizada_em) db.prepare('UPDATE contacts SET finalizada_em = NULL WHERE id = ?').run(c.id);
  const [quem] = candidatos(c.setor_id, cfg, abertasPorPessoa(conversasAbertas()));
  if (!quem) return null;
  entregar(c.id, quem);
  return quem.id;
}

/** Alguém ficou disponível: entrega a fila que estava parada, da espera mais antiga para a mais nova. */
export function distribuirFila() {
  const cfg = lerDistribuicao();
  if (!cfg.ligada) return 0;
  const abertas = conversasAbertas();
  const fila = abertas.filter((c) => !c.atendente_id && c.sender === 'client').sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (!fila.length) return 0;
  const carga = abertasPorPessoa(abertas);
  let n = 0;
  for (const c of fila) {
    const [quem] = candidatos(c.setor_id, cfg, carga);
    if (!quem) continue;
    entregar(c.id, quem);
    carga[quem.id] = (carga[quem.id] || 0) + 1;
    n += 1;
  }
  return n;
}

aoChegarMensagemDeCliente(distribuirConversa);

/**
 * Resumo do atendimento da unidade atual, como a pessoa pode ver:
 * os setores (e "Sem setor") com esperando / em atendimento / na fila,
 * quem espera há mais tempo e quem da equipe está online.
 */
export function centralDaUnidade(unidadeId, userId, veTodas) {
  const setores = listarSetores();
  const equipe = atendentesDaUnidade(unidadeId);
  const pres = presencas();
  const pessoa = (id) => {
    const p = equipe.find((e) => e.id === id);
    return p ? { id: p.id, nome: p.nome, online: Boolean(pres[id]?.online) } : null;
  };
  const visiveis = conversasAbertas().filter((c) => {
    if (veTodas) return true;
    if (c.atendente_id) return c.atendente_id === userId;
    return setorLiberaPara(c.setor_id, userId);
  });
  const existe = new Set(setores.map((s) => s.id));
  const grupo = (lista) => {
    const esperando = lista.filter((c) => c.sender === 'client').sort((a, b) => a.created_at.localeCompare(b.created_at));
    return {
      esperando: esperando.length,
      emAtendimento: lista.filter((c) => c.atendente_id).length,
      naFila: lista.filter((c) => !c.atendente_id).length,
      maiorEspera: esperando[0]?.created_at || null,
      lista: esperando.slice(0, 6).map((c) => ({
        id: c.id,
        nome: c.name,
        trecho: String(c.body || '').replace(/\s+/g, ' ').slice(0, 90),
        desde: c.created_at,
        atendente: c.atendente_id === userId ? 'você' : c.atendente_nome || null,
      })),
    };
  };
  const cartoes = setores.map((s) => {
    const membros = (s.membros.length ? s.membros : equipe.map((e) => e.id)).map(pessoa).filter(Boolean);
    return { id: s.id, nome: s.nome, cor: s.cor, todos: s.membros.length === 0, membros, ...grupo(visiveis.filter((c) => c.setor_id === s.id)) };
  });
  const sem = visiveis.filter((c) => !c.setor_id || !existe.has(c.setor_id));
  if (sem.length || !setores.length) cartoes.push({ id: null, nome: 'Sem setor', cor: '#94a3b8', todos: true, membros: equipe.map((e) => pessoa(e.id)), ...grupo(sem) });
  const geral = grupo(visiveis);
  return {
    ...geral,
    lista: undefined,
    finalizadasHoje: db.prepare('SELECT COUNT(*) n FROM contacts WHERE finalizada_em >= ?').get(inicioDoDiaLocal()).n,
    equipe: equipe.map((e) => pessoa(e.id)),
    eu: {
      id: userId,
      disponivel: pres[userId]?.disponivel ?? true,
      setores: setores.filter((s) => s.membros.includes(userId)).map((s) => s.id),
      // Conversas abertas comigo (para avisar quando chega uma nova).
      minhas: visiveis.filter((c) => c.atendente_id === userId).map((c) => ({ id: c.id, nome: c.name })),
    },
    distribuicao: lerDistribuicao(),
    setores: cartoes,
  };
}

function veTodas(req) {
  if (req.authType !== 'session') return true;
  return ehDono(req.authUser.id) || temEspecial(req.permissoes || permissoesNaUnidade(req.authUser.id, req.unidadeId), 'ver_todas_conversas');
}

function corpoDoSetor(req, res, unidadeId) {
  const nome = String(req.body?.nome || '').trim().slice(0, 40);
  if (!nome) return res.status(400).json({ error: 'Dê um nome ao setor.' }), null;
  const cor = CORES_SETOR.includes(req.body?.cor) ? req.body.cor : CORES_SETOR[db.prepare('SELECT COUNT(*) n FROM wa_setores').get().n % CORES_SETOR.length];
  const pode = new Set(atendentesDaUnidade(unidadeId).map((a) => a.id));
  const membros = [...new Set((Array.isArray(req.body?.membros) ? req.body.membros : []).map(String))];
  const fora = membros.find((m) => !pode.has(m));
  if (fora) return res.status(400).json({ error: 'Só entra no setor quem atende nesta unidade.' }), null;
  return { nome, cor, membros };
}

function gravarMembros(setorId, membros) {
  db.prepare('DELETE FROM wa_setor_membros WHERE setor_id = ?').run(setorId);
  const ins = db.prepare('INSERT INTO wa_setor_membros (setor_id, user_id) VALUES (?, ?)');
  for (const m of membros) ins.run(setorId, m);
}

export function registerSetoresRoutes(app) {
  const logado = (req, res) => {
    if (req.authType === 'session' && req.authUser) return true;
    res.status(403).json({ error: 'Disponível só para quem está logado.' });
    return false;
  };
  const gestor = (req, res) => {
    if (!logado(req, res)) return false;
    if (veTodas(req)) return true;
    res.status(403).json({ error: 'Só quem vê as conversas de todos organiza os setores.', code: 'SEM_PERMISSAO' });
    return false;
  };

  app.get('/api/conversas/central', (req, res) => {
    if (!logado(req, res)) return;
    const antes = presencas()[req.authUser.id]?.online;
    marcarVisto(req.authUser.id);
    // Acabou de ficar online: pega o que estava parado na fila.
    if (!antes) distribuirFila();
    res.json({ ok: true, ...centralDaUnidade(req.unidadeId, req.authUser.id, veTodas(req)), cores: CORES_SETOR, podeOrganizar: veTodas(req) });
  });

  app.post('/api/conversas/presenca', (req, res) => {
    if (!logado(req, res)) return;
    const disponivel = req.body?.disponivel === false ? 0 : 1;
    db.prepare('INSERT INTO wa_presenca (user_id, disponivel, visto_em) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET disponivel = excluded.disponivel, visto_em = excluded.visto_em').run(req.authUser.id, disponivel, agora());
    if (disponivel) distribuirFila();
    res.json({ ok: true, disponivel: Boolean(disponivel) });
  });

  app.get('/api/conversas/distribuicao', (req, res) => {
    if (!logado(req, res)) return;
    res.json({ ok: true, distribuicao: lerDistribuicao() });
  });

  app.patch('/api/conversas/distribuicao', (req, res) => {
    if (!gestor(req, res)) return;
    const atual = lerDistribuicao();
    const b = req.body || {};
    const nova = {
      ligada: b.ligada !== undefined ? Boolean(b.ligada) : atual.ligada,
      limite: b.limite !== undefined ? Math.max(0, Math.min(99, Math.floor(Number(b.limite) || 0))) : atual.limite,
      voltaParaQuem: b.voltaParaQuem !== undefined ? Boolean(b.voltaParaQuem) : atual.voltaParaQuem,
    };
    setSetting('atendimento_distribuicao', nova);
    const entregues = nova.ligada ? distribuirFila() : 0;
    res.json({ ok: true, distribuicao: nova, entregues });
  });

  app.get('/api/conversas/encerramento', (req, res) => {
    if (!logado(req, res)) return;
    res.json({ ok: true, encerramento: lerEncerramento() });
  });

  app.patch('/api/conversas/encerramento', (req, res) => {
    if (!gestor(req, res)) return;
    const atual = lerEncerramento();
    const b = req.body || {};
    const texto = b.texto !== undefined ? String(b.texto).trim() : atual.texto;
    if (texto.length > 1000) return res.status(400).json({ error: 'A mensagem passa de 1000 caracteres.' });
    const nova = { ligada: b.ligada !== undefined ? Boolean(b.ligada) : atual.ligada, texto: texto || ENCERRAMENTO_PADRAO_TEXTO };
    setSetting('atendimento_encerramento', nova);
    res.json({ ok: true, encerramento: nova });
  });

  app.get('/api/conversas/setores', (req, res) => {
    if (!logado(req, res)) return;
    res.json({ ok: true, setores: listarSetores(), cores: CORES_SETOR });
  });

  app.post('/api/conversas/setores', (req, res) => {
    if (!gestor(req, res)) return;
    const c = corpoDoSetor(req, res, req.unidadeId);
    if (!c) return;
    const id = uid('set');
    const ordem = db.prepare('SELECT COALESCE(MAX(ordem), 0) + 1 n FROM wa_setores').get().n;
    db.prepare('INSERT INTO wa_setores (id, nome, cor, ordem, criado_em) VALUES (?, ?, ?, ?, ?)').run(id, c.nome, c.cor, ordem, agora());
    gravarMembros(id, c.membros);
    res.json({ ok: true, setor: listarSetores().find((s) => s.id === id) });
  });

  app.patch('/api/conversas/setores/:id', (req, res) => {
    if (!gestor(req, res)) return;
    const atual = db.prepare('SELECT * FROM wa_setores WHERE id = ?').get(req.params.id);
    if (!atual) return res.status(404).json({ error: 'Setor não encontrado.' });
    const c = corpoDoSetor(req, res, req.unidadeId);
    if (!c) return;
    db.prepare('UPDATE wa_setores SET nome = ?, cor = ? WHERE id = ?').run(c.nome, c.cor, atual.id);
    gravarMembros(atual.id, c.membros);
    res.json({ ok: true, setor: listarSetores().find((s) => s.id === atual.id) });
  });

  app.delete('/api/conversas/setores/:id', (req, res) => {
    if (!gestor(req, res)) return;
    db.prepare('UPDATE contacts SET setor_id = NULL WHERE setor_id = ?').run(req.params.id);
    db.prepare('DELETE FROM wa_setor_membros WHERE setor_id = ?').run(req.params.id);
    db.prepare('DELETE FROM wa_setores WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  // Central da rede: o WhatsApp de cada unidade (números, fila e quem está online).
  app.get('/api/rede/whatsapp', (req, res) => {
    if (!logado(req, res)) return;
    const unidades = [];
    for (const id of unidadesPermitidas(req.authUser)) {
      const perm = permissoesNaUnidade(req.authUser.id, id);
      if (!pode(perm, 'conversas')) continue;
      const u = obterUnidade(id);
      if (!u) continue;
      const todas = ehDono(req.authUser.id) || temEspecial(perm, 'ver_todas_conversas');
      const dados = naUnidade(id, () => {
        const c = centralDaUnidade(id, req.authUser.id, todas);
        const numeros = listarNumeros().map((n) => {
          const f = formatarNumero(n);
          return { id: f.id, nome: f.nome, cor: f.cor, telefone: f.telefone, status: f.status, provedor: f.provedorNome, oficial: f.oficial, padrao: f.padrao };
        });
        return {
          numeros,
          esperando: c.esperando,
          emAtendimento: c.emAtendimento,
          naFila: c.naFila,
          maiorEspera: c.maiorEspera,
          finalizadasHoje: c.finalizadasHoje,
          distribuicao: c.distribuicao.ligada,
          equipe: c.equipe,
          setores: c.setores.map((s) => ({ id: s.id, nome: s.nome, cor: s.cor, esperando: s.esperando, naFila: s.naFila })),
        };
      });
      unidades.push({ ...unidadeFormatada(u), ...dados });
    }
    res.json({ ok: true, unidades });
  });
}
