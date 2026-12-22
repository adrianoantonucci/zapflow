// Instalação em SQLite → importador → mesma instalação no PostgreSQL, com proposta e exportação.
// Só roda com DATABASE_URL; cria um banco descartável e apaga no fim.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

if (!process.env.DATABASE_URL) {
  console.log('Sem DATABASE_URL: teste de migração pulado.');
  process.exit(0);
}
const pg = (await import('pg')).default;
const raiz = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zapflow-migra-'));
for (const p of ['server', 'scripts']) fs.cpSync(path.join(raiz, p), path.join(tmp, p), { recursive: true });
fs.copyFileSync(path.join(raiz, 'package.json'), path.join(tmp, 'package.json'));
fs.symlinkSync(path.join(raiz, 'node_modules'), path.join(tmp, 'node_modules'));

const nomeBanco = `zf_migra_${process.pid}`;
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query(`CREATE DATABASE ${nomeBanco}`);
const url = new URL(process.env.DATABASE_URL);
url.pathname = `/${nomeBanco}`;

const porta = 4300 + (process.pid % 500);
const base = `http://127.0.0.1:${porta}`;
const ambiente = { ...process.env, HOST: '127.0.0.1', PORT: String(porta) };
delete ambiente.NODE_ENV;
delete ambiente.ZAPFLOW_TEST_MEMORY;
delete ambiente.DATABASE_URL;
let servidor;
let cookie = '';

async function subir(extra) {
  let saida = '';
  servidor = spawn(process.execPath, ['server/index.mjs'], { cwd: tmp, env: { ...ambiente, ...extra } });
  servidor.stdout.on('data', (d) => { saida += d; });
  servidor.stderr.on('data', (d) => { saida += d; });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/auth/status`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Servidor não subiu:\n${saida}`);
}
async function parar() {
  if (!servidor || servidor.exitCode !== null || servidor.signalCode) return;
  const fim = new Promise((r) => servidor.once('exit', r));
  servidor.kill();
  await fim;
}
async function chamar(rota, corpo, unidade) {
  const r = await fetch(`${base}${rota}`, {
    method: corpo ? 'POST' : 'GET',
    headers: { cookie, origin: base, ...(unidade ? { 'x-zapflow-unidade': unidade } : {}), ...(corpo ? { 'content-type': 'application/json' } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const novo = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (novo) cookie = novo;
  return r;
}
async function ok(rota, corpo, unidade) {
  const r = await chamar(rota, corpo, unidade);
  const texto = await r.text();
  assert.ok(r.ok, `${rota} → ${r.status} ${texto.slice(0, 300)}`);
  return JSON.parse(texto);
}

try {
  const credencial = { email: 'teste@zapflow.test', password: 'SenhaDeTeste123' };
  await subir({});
  await ok('/api/auth/setup', { name: 'Teste', ...credencial });
  const contato = await ok('/api/contacts', { name: 'Cliente Migrado', phone: '5521912340001' });
  const antes = (await ok('/api/contacts')).map((c) => c.name).sort();
  const rede = await ok('/api/rede');
  const filial = (await ok('/api/rede/unidades', { empresaId: rede.empresaAtual.id, nome: 'Filial' })).unidade.id;
  await ok('/api/contacts', { name: 'Cliente da Filial', phone: '5541912340003' }, filial);
  await parar();

  const migrar = () => execFileSync(process.execPath, ['scripts/migrar-para-postgres.mjs'], { cwd: tmp, env: { ...ambiente, DATABASE_URL: url.href }, encoding: 'utf8', stdio: 'pipe' });
  assert.match(migrar(), /As contagens conferem/);
  assert.throws(migrar, /já tem tabelas/, 'não escreve por cima');

  await subir({ DATABASE_URL: url.href });
  cookie = '';
  await ok('/api/auth/login', credencial);
  assert.deepEqual((await ok('/api/contacts')).map((c) => c.name).sort(), antes, 'mesmos clientes');
  const daFilial = (await ok('/api/contacts', undefined, filial)).map((c) => c.name);
  assert.ok(daFilial.includes('Cliente da Filial') && !daFilial.includes('Cliente Migrado'), 'a filial continua com os dados dela');
  // Registro novo depois da importação: as sequências continuam de onde pararam.
  await ok('/api/contacts', { name: 'Cliente Novo', phone: '5531912340002' });

  const doc = await ok('/api/documents/generate', { contact_id: contato.id, doc_type: 'proposta' });
  assert.equal(doc.engine, 'python3');
  assert.match(doc.proposal.content_md, /Cliente Migrado/, 'o motor leu os dados do PostgreSQL');

  const principal = (await ok('/api/rede')).unidadeAtual.id;
  const exp = await chamar(`/api/rede/unidades/${principal}/exportar`);
  assert.equal(exp.status, 200, 'exporta a unidade');
  const arq = path.join(tmp, 'exportada.sqlite');
  fs.writeFileSync(arq, Buffer.from(await exp.arrayBuffer()));
  const d = new DatabaseSync(arq, { readOnly: true });
  assert.ok(d.prepare('SELECT name FROM contacts').all().some((c) => c.name === 'Cliente Migrado'), 'a exportação traz os dados');
  d.close();
  console.log('OK: migração, proposta e exportação no PostgreSQL.');
} finally {
  await parar();
  await admin.query(`DROP DATABASE IF EXISTS ${nomeBanco} WITH (FORCE)`);
  await admin.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}
