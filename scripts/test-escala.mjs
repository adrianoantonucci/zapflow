/**
 * Escala: a unidade com 10 mil clientes, 100 mil mensagens, 3 mil propostas, 3 mil pedidos e
 * 20 mil lançamentos continua usável. Antes desta rodada o servidor levava 81 s para subir
 * (reindex quadrático da busca), o bootstrap 13 s e 19 MB, e o Funil 90 s para abrir.
 *
 * - O servidor sobe e o índice de busca reindexa em poucos segundos.
 * - O bootstrap responde em tempo de gente e vai comprimido (gzip) pela rede.
 * - A lista de clientes responde 204 quando nada mudou e volta a mandar quando muda.
 * - Abrir uma conversa usa índice (não varre todas as mensagens).
 * - O funil de rastreamento não manda a base inteira em cada etapa, e as pastas de origem somam a base.
 *   node scripts/test-escala.mjs
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';

const porta = await new Promise((ok) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => ok(p));
  });
});
Object.assign(process.env, { NODE_ENV: 'test', ZAPFLOW_TEST_MEMORY: '1', PORT: String(porta), HOST: '127.0.0.1' });
const { db, naUnidade, unidadeAtualId } = await import('../server/db.mjs');
await import('../server/index.mjs');
const { reindexConsultFts } = await import('../server/intel/search.mjs');
const BASE = `http://127.0.0.1:${porta}`;
for (let i = 0; i < 100; i++) {
  try {
    if ((await fetch(`${BASE}/api/health`)).ok) break;
  } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

// Sessão do dono
let cookie = '';
const api = async (p, { method = 'GET', body, headers = {} } = {}) => {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', Origin: BASE, Cookie: cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const c of r.headers.getSetCookie?.() || []) {
    const [par] = c.split(';');
    const k = par.slice(0, par.indexOf('='));
    cookie = [...cookie.split('; ').filter((x) => x && !x.startsWith(k + '=')), par].join('; ');
  }
  return r;
};
await api('/api/auth/setup', { method: 'POST', body: { name: 'Dona Escala', email: 'dona@escala.local', password: 'SenhaForte123' } });
if (!(await (await api('/api/auth/status')).json()).authenticated) await api('/api/auth/login', { method: 'POST', body: { email: 'dona@escala.local', password: 'SenhaForte123' } });

// ── Enche a unidade ───────────────────────────────────────────────────────────
function inserirMuitos(tabela, n, linha) {
  const cols = db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info('${tabela}')`).all();
  const base = {};
  for (const c of cols) if (c.nn && c.d === null) base[c.name] = /INT|REAL/i.test(c.type) ? 0 : '';
  const exemplo = { ...base, ...linha(0) };
  const nomes = Object.keys(exemplo);
  const st = db.prepare(`INSERT INTO ${tabela} (${nomes.join(',')}) VALUES (${nomes.map(() => '?').join(',')})`);
  db.exec('BEGIN');
  for (let i = 0; i < n; i++) {
    const l = { ...base, ...linha(i) };
    st.run(...nomes.map((k) => l[k] ?? null));
  }
  db.exec('COMMIT');
}
const N = 10000;
const dia = (d) => new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString();
const etapas = ['novo', 'qualificacao', 'proposta', 'reuniao', 'fechado'];
const t0 = Date.now();
const encher = () => {
inserirMuitos('contacts', N, (i) => ({ id: `esc_${i}`, name: `Cliente ${i}`, phone: `55119${String(10000000 + i)}`, stage: etapas[i % 5], niche: 'Serviços', deal_value: (i % 7) * 500, dossier_json: '{}', email: `c${i}@escala.local`, created_at: dia(i % 300), last_message_at: dia(i % 300), sort_order: i, ciclo: 'lead' }));
inserirMuitos('messages', N * 10, (i) => ({ id: `m_${i}`, contact_id: `esc_${i % N}`, sender: i % 2 ? 'agent' : 'client', body: 'Oi, tudo bem? Quanto custa?', meta_json: '{}', created_at: dia(i % 300) }));
inserirMuitos('proposals', 3000, (i) => ({ id: `p_${i}`, contact_id: `esc_${i * 3}`, title: `Proposta ${i}`, amount: 1200, content_md: '', status: ['draft', 'sent', 'accepted'][i % 3], created_at: dia(i % 300), doc_type: 'proposta', a4_json: '{}' }));
inserirMuitos('orders', 3000, (i) => ({ id: `o_${i}`, contact_id: `esc_${i * 2}`, customer_name: `Cliente ${i * 2}`, item_name: 'Plano', quantity: 1, total_amount: 890, op_stage: 'novo', created_at: dia(i % 300), payment_status: i % 2 ? 'paid' : 'pending', sort_order: i }));
inserirMuitos('fin_entries', 20000, (i) => ({ id: `f_${i}`, entry_type: i % 3 ? 'receivable' : 'payable', status: i % 4 ? 'paid' : 'open', title: `L${i}`, contact_id: i % 3 ? `esc_${i % N}` : null, amount_cents: 89000, paid_cents: i % 4 ? 89000 : 0, currency: 'BRL', fx_rate: 1, competence_date: dia(i % 340).slice(0, 10), due_date: dia(i % 340).slice(0, 10), paid_at: i % 4 ? dia(i % 340) : null, installment_no: 1, installment_total: 1, created_at: dia(i % 340), updated_at: dia(i % 340), created_by: 'teste' }));
};
naUnidade(unidadeAtualId(), encher);
console.log(`base montada em ${Date.now() - t0} ms`);

let falhou = false;
try {
  // Busca: reindexar a base inteira não pode ser quadrático.
  let t = Date.now();
  naUnidade(unidadeAtualId(), () => reindexConsultFts());
  const msReindex = Date.now() - t;
  console.log(`reindex da busca: ${msReindex} ms`);
  assert.ok(msReindex < 8000, `reindex da busca levou ${msReindex} ms (era 72 s antes da correção)`);

  // Bootstrap: tempo e tamanho comprimido.
  const comGzip = () =>
    new Promise((ok, erro) => {
      const ini = Date.now();
      http
        .get(`${BASE}/api/bootstrap`, { headers: { Cookie: cookie, 'Accept-Encoding': 'gzip' } }, (res) => {
          let n = 0;
          res.on('data', (d) => (n += d.length));
          res.on('end', () => ok({ status: res.statusCode, gzip: res.headers['content-encoding'] === 'gzip', bytes: n, ms: Date.now() - ini }));
        })
        .on('error', erro);
    });
  await comGzip(); // aquece
  const b = await comGzip();
  console.log(`bootstrap: ${b.ms} ms, ${Math.round(b.bytes / 1024)} KB na rede (gzip: ${b.gzip})`);
  assert.equal(b.status, 200);
  assert.ok(b.gzip, 'o bootstrap precisa ir comprimido');
  assert.ok(b.bytes < 4 * 1024 * 1024, `bootstrap com ${Math.round(b.bytes / 1024)} KB na rede`);
  assert.ok(b.ms < 15000, `bootstrap levou ${b.ms} ms`);

  // Lista de clientes: 204 quando nada mudou, 200 quando mudou.
  let r = await api('/api/contacts');
  const versao = r.headers.get('X-Contatos-Versao');
  assert.ok(versao, 'a lista de clientes manda a versão');
  r = await api(`/api/contacts?versao=${encodeURIComponent(versao)}`);
  assert.equal(r.status, 204, 'nada mudou: 204 sem corpo');
  await api('/api/contacts', { method: 'POST', body: { name: 'Cliente novo da escala', phone: '5511988887777' } });
  r = await api(`/api/contacts?versao=${encodeURIComponent(versao)}`);
  assert.equal(r.status, 200, 'mudou: manda a lista de novo');
  assert.notEqual(r.headers.get('X-Contatos-Versao'), versao);
  assert.ok((await r.json()).some((c) => c.name === 'Cliente novo da escala'));

  // Conversa: busca por índice, não por varredura.
  const plano = naUnidade(unidadeAtualId(), () => db.prepare(process.env.DATABASE_URL ? 'SELECT 1 WHERE ? IS NOT NULL' : "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE contact_id = ? ORDER BY created_at").all('esc_1').map((x) => x.detail).join(' | '));
  if (!process.env.DATABASE_URL) assert.match(plano, /USING (COVERING )?INDEX idx_messages_contato/, `mensagens da conversa sem índice: ${plano}`);
  t = Date.now();
  r = await api('/api/contacts/esc_42/messages?notas=1');
  assert.equal(r.status, 200);
  console.log(`abrir conversa: ${Date.now() - t} ms`);

  // Rastreamento: o funil não pode carregar a base inteira em cada etapa.
  r = await api('/api/tracking/v3/overview?model=last_non_direct&windowDays=30');
  const visao = await r.json();
  const funil = visao.funnel;
  // As pastas de origem contam a base inteira (antes saíam das 40 jornadas recentes).
  const somaPastas = (visao.originSummary || []).reduce((n, p) => n + p.total, 0);
  assert.equal(somaPastas, funil.baseLayer.find((s) => s.id === 'base_total').count, 'as pastas de origem somam a base inteira');
  assert.ok((visao.originSummary || []).every((p) => p.items.length <= 12), 'a pasta manda só uma amostra');
  const base = (funil?.baseLayer || []).find((s) => s.id === 'base_total');
  assert.ok(base && base.count >= N, 'a etapa conta a base inteira');
  assert.ok((base.contacts || []).length <= 50, `a etapa mandou ${(base.contacts || []).length} contatos (máximo 50)`);
  console.log('ok: escala');
} catch (e) {
  falhou = true;
  console.error(e);
} finally {
  process.exit(falhou ? 1 : 0);
}
