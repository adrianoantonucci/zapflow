import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { USA_POSTGRES } from './banco.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { db, getSetting, uid, aoAbrirUnidade } from './db.mjs';
import { atributos, primeiraTag, tags } from './texto-seguro.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PY_ENGINE = path.join(__dirname, 'doc_engine.py');

function runPythonDocEngine(payload) {
  return new Promise((resolve, reject) => {
    // Com prazo: um arquivo travado não prende um processo para sempre.
    const child = execFile('python3', [PY_ENGINE], { maxBuffer: 20 * 1024 * 1024, timeout: 30000, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      if (stdout && stdout.trim()) {
        try {
          const parsed = JSON.parse(stdout);
          if (parsed.ok) return resolve(parsed);
          return reject(new Error(parsed.error || stderr || 'Erro no motor Python.'));
        } catch {
          // fall through
        }
      }
      reject(new Error(stderr || err?.message || 'Falha ao executar doc_engine.py'));
    });
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

db.exec(`
  CREATE TABLE IF NOT EXISTS document_templates (
    id TEXT PRIMARY KEY,
    doc_type TEXT NOT NULL DEFAULT 'proposta',
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    header_html TEXT NOT NULL DEFAULT '',
    body_html TEXT NOT NULL,
    footer_html TEXT NOT NULL DEFAULT '',
    margins_json TEXT NOT NULL DEFAULT '{}',
    is_default INTEGER NOT NULL DEFAULT 0,
    source_filename TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

try { db.exec("ALTER TABLE proposals ADD COLUMN a4_json TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE proposals ADD COLUMN template_id TEXT"); } catch {}
try { db.exec("ALTER TABLE document_templates ADD COLUMN theme TEXT NOT NULL DEFAULT 'executivo'"); } catch {}

const DEFAULT_MARGINS = {
  superior: 2.8,
  inferior: 2.2,
  esquerda: 2.4,
  direita: 2.2,
  cabecalhoTopo: 1.0,
  rodapeBase: 1.0,
};

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h1|h2|h3|h4|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textToHtml(text) {
  return String(text || '')
    .trim()
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return '';
      if (lines.every((l) => l.startsWith('•') || l.startsWith('- '))) {
        return `<ul style="margin:6px 0 10px 18px;">${lines.map((l) => `<li>${escapeHtml(l.replace(/^[•-]\s*/, ''))}</li>`).join('')}</ul>`;
      }
      return `<p style="margin:0 0 10px;">${lines.map(escapeHtml).join('<br/>')}</p>`;
    })
    .join('');
}

// --- Zero-dependency native .docx ZIP + WordprocessingML extractor ---
function readZipEntries(buffer) {
  const entries = new Map();
  // Locate End of Central Directory (0x06054b50)
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return entries;
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  const cdCount = buffer.readUInt16LE(eocd + 10);
  let pos = cdOffset;
  for (let i = 0; i < cdCount && pos + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buffer.length) continue;
    const lNameLen = buffer.readUInt16LE(localOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const slice = buffer.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries.set(name, slice);
      else if (method === 8) entries.set(name, zlib.inflateRawSync(slice));
    } catch {
      // skip corrupted entry
    }
  }
  return entries;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function wordXmlToHtml(xml) {
  if (!xml) return '';
  // Leitura linear (texto-seguro): a regex preguiçosa travava o servidor com tag sem fechar.
  const out = [];
  for (const { conteudo: p } of tags(xml, 'w:p')) {
    const estilo = atributos(primeiraTag(p, 'w:pStyle')?.attrs)['w:val'] || '';
    const isHeading = /^(heading|title|t[ií]tulo)/i.test(estilo);
    let lineHtml = '';
    for (const { conteudo: r } of tags(p, 'w:r')) {
      const texts = tags(r, 'w:t').map((m) => decodeXmlEntities(m.conteudo)).join('');
      if (!texts) continue;
      const bold = /<w:b(?:\s|\/|>)/.test(r) && !/<w:b\s+w:val="0"/.test(r);
      const italic = /<w:i(?:\s|\/|>)/.test(r) && !/<w:i\s+w:val="0"/.test(r);
      let chunk = escapeHtml(texts);
      if (bold) chunk = `<strong>${chunk}</strong>`;
      if (italic) chunk = `<em>${chunk}</em>`;
      lineHtml += chunk;
    }
    if (!lineHtml.trim()) continue;
    if (isHeading) {
      out.push(`<h3 style="margin:12px 0 6px;font-size:13pt;color:#0f172a;">${lineHtml}</h3>`);
    } else {
      out.push(`<p style="margin:0 0 9px;">${lineHtml}</p>`);
    }
  }
  return out.join('\n');
}

function parseImportedFile(filename, contentBase64) {
  const lower = String(filename || '').toLowerCase();
  const buf = Buffer.from(String(contentBase64 || ''), 'base64');
  if (lower.endsWith('.docx')) {
    const entries = readZipEntries(buf);
    const docXml = entries.get('word/document.xml')?.toString('utf8') || '';
    const hdrXml = entries.get('word/header1.xml')?.toString('utf8') || entries.get('word/header2.xml')?.toString('utf8') || '';
    const ftrXml = entries.get('word/footer1.xml')?.toString('utf8') || entries.get('word/footer2.xml')?.toString('utf8') || '';
    const bodyHtml = wordXmlToHtml(docXml);
    if (!bodyHtml.trim()) throw new Error('Não foi possível extrair texto deste arquivo .docx.');
    return {
      header_html: hdrXml ? wordXmlToHtml(hdrXml) : '',
      body_html: bodyHtml,
      footer_html: ftrXml ? wordXmlToHtml(ftrXml) : '',
    };
  }
  const text = buf.toString('utf8');
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    const body = primeiraTag(text, 'body', { maiusculas: true });
    return {
      header_html: '',
      body_html: (body ? body.conteudo : text).trim(),
      footer_html: '',
    };
  }
  return {
    header_html: '',
    body_html: textToHtml(text),
    footer_html: '',
  };
}

const DEFAULT_TEMPLATES = [
  {
    id: 'tpl_proposta_padrao',
    doc_type: 'proposta',
    theme: 'executivo',
    name: 'Proposta Comercial Oficial',
    description: 'Layout executivo com capa tipográfica, diagnóstico do CRM, cronograma em 3 fases, investimento destacado e Pix.',
    header_html: `<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #cbd5e1;padding-bottom:6px;font-size:8.5pt;color:#475569;">
      <strong style="color:#0f172a;letter-spacing:-0.01em;">{{empresa.nome}}</strong>
      <span>PROPOSTA COMERCIAL · {{proposta.codigo}} · {{proposta.data}}</span>
    </div>`,
    body_html: `<div class="a4-banner">
      <div class="a4-banner-sub">PROPOSTA COMERCIAL · REF. {{proposta.codigo}}</div>
      <div class="a4-banner-title">{{proposta.titulo}}</div>
    </div>
    <div class="a4-meta-grid">
      <div class="a4-meta-card"><span>Preparada para</span><strong>{{cliente.nome}}</strong></div>
      <div class="a4-meta-card"><span>Validade da condição</span><strong>Até {{proposta.validade}}</strong></div>
      <div class="a4-meta-card"><span>Investimento</span><strong>{{proposta.valor}}</strong></div>
    </div>
    <h3>1. Diagnóstico e Objetivo</h3>
    <div class="a4-callout">
      <p style="margin:0;">{{cliente.dor}}</p>
    </div>
    <p style="margin:0 0 10px;">Esta proposta apresenta o plano de execução desenhado sob medida para <strong>{{cliente.nome}}</strong> ({{cliente.telefone}}), com foco em previsibilidade operacional, ganho de velocidade no atendimento e retorno mensurável.</p>
    <h3>2. Escopo e Entregáveis</h3>
    <div>{{ia.escopo}}</div>
    <h3>3. Cronograma de Implantação</h3>
    <ul style="margin:6px 0 12px 18px;padding:0;">
      <li><strong>Semana 1 — Alinhamento e Setup:</strong> configuração do ambiente, fluxos prioritários e validação de metas com {{cliente.nome}}.</li>
      <li><strong>Semana 2 — Operação Assistida:</strong> ativação em produção, ajustes finos de atendimento e acompanhamento direto no WhatsApp.</li>
      <li><strong>Semana 3 em diante — Escala e Otimização:</strong> revisão de indicadores, relatórios executivos e melhorias contínuas.</li>
    </ul>
    <div class="a4-price-strip">
      <div>
        <div style="font-size:8pt;letter-spacing:0.08em;text-transform:uppercase;opacity:0.75;">INVESTIMENTO TOTAL · {{produto.nome}}</div>
        <div style="font-size:9pt;opacity:0.88;margin-top:2px;">Pagamento via Pix: {{pix.chave}} · Condição válida até {{proposta.validade}}</div>
      </div>
      <strong>{{proposta.valor}}</strong>
    </div>
    <h3>4. Próximos Passos</h3>
    <p style="margin:0;">Para iniciar imediatamente, basta responder <strong>“De acordo”</strong> no WhatsApp ou efetuar a confirmação via Pix. Nossa equipe inicia o onboarding no mesmo dia útil.</p>`,
    footer_html: `<div style="display:flex;justify-content:space-between;border-top:1px solid #cbd5e1;padding-top:6px;font-size:8pt;color:#64748b;">
      <span>{{empresa.nome}} · {{operador.nome}}</span>
      <span>Confidencial · {{cliente.nome}} · {{proposta.valor}}</span>
    </div>`,
  },
  {
    id: 'tpl_contrato_padrao',
    doc_type: 'contrato',
    theme: 'juridico',
    name: 'Contrato de Prestação de Serviços',
    description: 'Instrumento jurídico formal em papel marfim com qualificação das partes, 6 cláusulas completas, LGPD, foro e assinatura dupla.',
    header_html: `<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #cbd5e1;padding-bottom:6px;font-size:8.5pt;color:#475569;">
      <strong style="color:#1c1917;">{{empresa.nome}}</strong>
      <span>INSTRUMENTO PARTICULAR DE CONTRATO · {{proposta.codigo}}</span>
    </div>`,
    body_html: `<div class="a4-banner">
      <div class="a4-banner-sub">INSTRUMENTO PARTICULAR DE PRESTAÇÃO DE SERVIÇOS</div>
      <div class="a4-banner-title">{{proposta.titulo}}</div>
    </div>
    <div class="a4-meta-grid">
      <div class="a4-meta-card"><span>Contratante</span><strong>{{cliente.nome}}</strong></div>
      <div class="a4-meta-card"><span>Contratada</span><strong>{{empresa.nome}}</strong></div>
      <div class="a4-meta-card"><span>Valor Acordado</span><strong>{{proposta.valor}}</strong></div>
    </div>
    <div class="a4-callout">
      <p style="margin:0 0 6px;"><strong>CONTRATADA:</strong> {{empresa.nome}}, neste ato representada por {{operador.nome}} ({{operador.email}}).</p>
      <p style="margin:0;"><strong>CONTRATANTE:</strong> {{cliente.nome}}, contato oficial via WhatsApp {{cliente.telefone}}.</p>
    </div>
    <h3>Cláusula 1ª — Do Objeto</h3>
    <p style="margin:0 0 8px;">O presente instrumento tem por objeto a prestação dos serviços descritos abaixo, referente a <strong>{{produto.nome}}</strong>:</p>
    <div>{{ia.escopo}}</div>
    <h3>Cláusula 2ª — Da Remuneração e Pagamento</h3>
    <p style="margin:0 0 10px;">Pelos serviços contratados, a CONTRATANTE pagará à CONTRATADA o valor total de <strong>{{proposta.valor}}</strong>, mediante transferência Pix para a chave <strong>{{pix.chave}}</strong> ou condição formalizada entre as partes.</p>
    <h3>Cláusula 3ª — Dos Prazos e Obrigações</h3>
    <p style="margin:0 0 10px;">A CONTRATADA compromete-se a executar o escopo com diligência técnica e relatórios periódicos. A CONTRATANTE obriga-se a fornecer acessos, aprovações e informações necessárias em tempo hábil.</p>
    <h3>Cláusula 4ª — Confidencialidade e LGPD</h3>
    <p style="margin:0 0 10px;">As partes obrigam-se a manter sigilo absoluto sobre dados comerciais, credenciais e informações tratadas durante a vigência deste contrato, em estrita observância à Lei Geral de Proteção de Dados (Lei nº 13.709/2018).</p>
    <h3>Cláusula 5ª — Vigência, Rescisão e Foro</h3>
    <p style="margin:0 0 12px;">Este contrato entra em vigor na data de sua assinatura ({{proposta.data}}), podendo ser rescindido por qualquer das partes mediante aviso prévio escrito de 15 (quinze) dias. Fica eleito o foro da comarca da CONTRATADA para dirimir eventuais controvérsias.</p>
    <div style="margin-top:26px;display:grid;grid-template-columns:1fr 1fr;gap:32px;page-break-inside:avoid;">
      <div style="text-align:center;">
        <div style="border-top:1px solid #334155;padding-top:6px;font-size:9.5pt;font-weight:700;">{{empresa.nome}}</div>
        <div style="font-size:8.5pt;color:#64748b;">CONTRATADA · {{operador.nome}}</div>
      </div>
      <div style="text-align:center;">
        <div style="border-top:1px solid #334155;padding-top:6px;font-size:9.5pt;font-weight:700;">{{cliente.nome}}</div>
        <div style="font-size:8.5pt;color:#64748b;">CONTRATANTE · Data: ____/____/______</div>
      </div>
    </div>`,
    footer_html: `<div style="display:flex;justify-content:space-between;border-top:1px solid #cbd5e1;padding-top:6px;font-size:8pt;color:#64748b;">
      <span>{{empresa.nome}} · Contrato de Prestação de Serviços</span>
      <span>Ref.: {{proposta.codigo}} · Emitido em {{proposta.data}}</span>
    </div>`,
  },
  {
    id: 'tpl_aviso_padrao',
    doc_type: 'aviso',
    theme: 'tech',
    name: 'Aviso / Comunicado Oficial',
    description: 'Comunicado moderno com cabeçalho em destaque, resumo do destinatário, quadro de orientação e assinatura do responsável.',
    header_html: `<div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #cbd5e1;padding-bottom:6px;font-size:8.5pt;color:#475569;">
      <strong style="color:#0f172a;">{{empresa.nome}}</strong>
      <span>COMUNICADO OFICIAL · {{proposta.codigo}} · {{proposta.data}}</span>
    </div>`,
    body_html: `<div class="a4-banner">
      <div class="a4-banner-sub">COMUNICADO OFICIAL · {{empresa.nome}}</div>
      <div class="a4-banner-title">{{proposta.titulo}}</div>
    </div>
    <div class="a4-meta-grid">
      <div class="a4-meta-card"><span>Destinatário</span><strong>{{cliente.nome}}</strong></div>
      <div class="a4-meta-card"><span>Data de Emissão</span><strong>{{proposta.data}}</strong></div>
      <div class="a4-meta-card"><span>Responsável</span><strong>{{operador.nome}}</strong></div>
    </div>
    <p style="margin:0 0 12px;">Prezado(a) <strong>{{cliente.nome}}</strong>,</p>
    <p style="margin:0 0 12px;">Encaminhamos este comunicado oficial para registrar e alinhar as informações abaixo referentes ao seu atendimento junto à <strong>{{empresa.nome}}</strong>:</p>
    <h3>Informações e Orientações</h3>
    <div class="a4-callout">
      <div>{{ia.escopo}}</div>
    </div>
    <h3>Canal de Atendimento e Confirmação</h3>
    <p style="margin:0 0 14px;">Em caso de dúvidas, necessidade de reagendamento ou confirmação imediata, nossa equipe permanece à disposição pelo WhatsApp cadastrado ({{cliente.telefone}}) ou pelo e-mail <strong>{{operador.email}}</strong>.</p>
    <p style="margin:18px 0 0;">Atenciosamente,<br/><strong>{{operador.nome}}</strong><br/><span style="font-size:9pt;opacity:0.75;">{{empresa.nome}} · Operação e Relacionamento</span></p>`,
    footer_html: `<div style="display:flex;justify-content:space-between;border-top:1px solid #cbd5e1;padding-top:6px;font-size:8pt;color:#64748b;">
      <span>{{empresa.nome}} · Comunicado Oficial</span>
      <span>Destinatário: {{cliente.nome}} · {{proposta.data}}</span>
    </div>`,
  },
];

function seedDefaultTemplates() {
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO document_templates (id, doc_type, name, description, header_html, body_html, footer_html, margins_json, theme, is_default, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const upgrade = db.prepare(
    `UPDATE document_templates
     SET description = ?, header_html = ?, body_html = ?, footer_html = ?, theme = ?, updated_at = ?
     WHERE id = ?`
  );

  for (const tpl of DEFAULT_TEMPLATES) {
    const existing = db.prepare('SELECT id, body_html FROM document_templates WHERE id = ?').get(tpl.id);
    if (!existing) {
      insert.run(
        tpl.id,
        tpl.doc_type,
        tpl.name,
        tpl.description,
        tpl.header_html,
        tpl.body_html,
        tpl.footer_html,
        JSON.stringify(DEFAULT_MARGINS),
        tpl.theme,
        1,
        now,
        now
      );
    } else if (!String(existing.body_html || '').includes('a4-banner')) {
      // Atualiza modelos padrão antigos para o novo layout executivo com temas PowerPoint
      upgrade.run(tpl.description, tpl.header_html, tpl.body_html, tpl.footer_html, tpl.theme, now, tpl.id);
    }
  }
}

aoAbrirUnidade(seedDefaultTemplates);

function fillTokens(html, map) {
  let out = String(html || '');
  for (const [k, v] of Object.entries(map)) {
    out = out.split(k).join(v);
  }
  return out;
}

export function registerDocTemplateRoutes(app, { callBYOK }) {
  app.get('/api/doc-templates', (req, res) => {
    const type = req.query.doc_type ? String(req.query.doc_type) : null;
    const rows = type
      ? db.prepare('SELECT * FROM document_templates WHERE doc_type = ? ORDER BY is_default DESC, updated_at DESC').all(type)
      : db.prepare('SELECT * FROM document_templates ORDER BY doc_type ASC, is_default DESC, updated_at DESC').all();
    res.json({
      ok: true,
      templates: rows.map((r) => ({ ...r, margins: JSON.parse(r.margins_json || '{}') })),
    });
  });

  app.post('/api/doc-templates', (req, res) => {
    const b = req.body || {};
    const docType = ['proposta', 'contrato', 'aviso'].includes(String(b.doc_type)) ? String(b.doc_type) : 'proposta';
    const name = String(b.name || '').trim().slice(0, 120);
    const bodyHtml = String(b.body_html || '').trim();
    if (!name || !bodyHtml) return res.status(400).json({ ok: false, error: 'Informe nome e conteúdo do modelo.' });
    const id = uid('tpl');
    const now = new Date().toISOString();
    const isDefault = b.is_default ? 1 : 0;
    const theme = ['executivo', 'suico', 'pitch', 'juridico', 'tech', 'luxo'].includes(String(b.theme)) ? String(b.theme) : 'executivo';
    if (isDefault) db.prepare('UPDATE document_templates SET is_default = 0 WHERE doc_type = ?').run(docType);
    db.prepare(
      `INSERT INTO document_templates (id, doc_type, name, description, header_html, body_html, footer_html, margins_json, theme, is_default, source_filename, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      docType,
      name,
      String(b.description || '').trim().slice(0, 300),
      String(b.header_html || ''),
      bodyHtml,
      String(b.footer_html || ''),
      JSON.stringify(b.margins || DEFAULT_MARGINS),
      theme,
      isDefault,
      b.source_filename ? String(b.source_filename).slice(0, 160) : null,
      now,
      now
    );
    const row = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(id);
    res.status(201).json({ ok: true, template: { ...row, margins: JSON.parse(row.margins_json || '{}') } });
  });

  app.patch('/api/doc-templates/:id', (req, res) => {
    const cur = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: 'Modelo não encontrado.' });
    const b = req.body || {};
    const docType = b.doc_type && ['proposta', 'contrato', 'aviso'].includes(String(b.doc_type)) ? String(b.doc_type) : cur.doc_type;
    const name = b.name !== undefined ? String(b.name).trim().slice(0, 120) : cur.name;
    const description = b.description !== undefined ? String(b.description).trim().slice(0, 300) : cur.description;
    const headerHtml = b.header_html !== undefined ? String(b.header_html) : cur.header_html;
    const bodyHtml = b.body_html !== undefined ? String(b.body_html) : cur.body_html;
    const footerHtml = b.footer_html !== undefined ? String(b.footer_html) : cur.footer_html;
    const marginsJson = b.margins ? JSON.stringify(b.margins) : cur.margins_json;
    const theme = b.theme && ['executivo', 'suico', 'pitch', 'juridico', 'tech', 'luxo'].includes(String(b.theme)) ? String(b.theme) : (cur.theme || 'executivo');
    const isDefault = b.is_default !== undefined ? (b.is_default ? 1 : 0) : cur.is_default;
    if (isDefault) db.prepare('UPDATE document_templates SET is_default = 0 WHERE doc_type = ?').run(docType);
    db.prepare(
      `UPDATE document_templates SET doc_type = ?, name = ?, description = ?, header_html = ?, body_html = ?, footer_html = ?, margins_json = ?, theme = ?, is_default = ?, updated_at = ? WHERE id = ?`
    ).run(docType, name, description, headerHtml, bodyHtml, footerHtml, marginsJson, theme, isDefault, new Date().toISOString(), cur.id);
    const row = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(cur.id);
    res.json({ ok: true, template: { ...row, margins: JSON.parse(row.margins_json || '{}') } });
  });

  app.post('/api/doc-templates/:id/set-default', (req, res) => {
    const cur = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: 'Modelo não encontrado.' });
    db.prepare('UPDATE document_templates SET is_default = 0 WHERE doc_type = ?').run(cur.doc_type);
    db.prepare('UPDATE document_templates SET is_default = 1, updated_at = ? WHERE id = ?').run(new Date().toISOString(), cur.id);
    res.json({ ok: true });
  });

  app.delete('/api/doc-templates/:id', (req, res) => {
    const cur = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(req.params.id);
    if (!cur) return res.status(404).json({ ok: false, error: 'Modelo não encontrado.' });
    db.prepare('DELETE FROM document_templates WHERE id = ?').run(cur.id);
    res.json({ ok: true });
  });

  app.post('/api/doc-templates/import', async (req, res) => {
    try {
      const b = req.body || {};
      const filename = String(b.filename || 'modelo.txt').trim();
      const docType = ['proposta', 'contrato', 'aviso'].includes(String(b.doc_type)) ? String(b.doc_type) : 'proposta';
      const name = String(b.name || filename.replace(/\.[^.]+$/, '')).trim().slice(0, 120) || 'Modelo importado';
      if (!b.contentBase64) return res.status(400).json({ ok: false, error: 'Envie o arquivo para importar.' });

      const parsed = filename.toLowerCase().endsWith('.docx')
        ? await runPythonDocEngine({ action: 'import_docx', content_base64: b.contentBase64 })
        : parseImportedFile(filename, b.contentBase64);
      const id = uid('tpl');
      const now = new Date().toISOString();
      const isDefault = b.setDefault !== false ? 1 : 0;
      if (isDefault) db.prepare('UPDATE document_templates SET is_default = 0 WHERE doc_type = ?').run(docType);

      db.prepare(
        `INSERT INTO document_templates (id, doc_type, name, description, header_html, body_html, footer_html, margins_json, is_default, source_filename, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id,
        docType,
        name,
        `Importado de ${filename}`,
        parsed.header_html,
        parsed.body_html,
        parsed.footer_html,
        JSON.stringify(DEFAULT_MARGINS),
        isDefault,
        filename,
        now,
        now
      );
      const row = db.prepare('SELECT * FROM document_templates WHERE id = ?').get(id);
      res.status(201).json({ ok: true, template: { ...row, margins: JSON.parse(row.margins_json || '{}') }, engine: filename.toLowerCase().endsWith('.docx') ? 'python3' : 'node' });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Falha ao importar modelo.' });
    }
  });

  // --- Geração via Python (doc_engine.py puxa todos os dados do CRM no SQLite + aplica o Modelo Guia + BYOK opcional) ---
  app.post('/api/documents/generate', async (req, res) => {
    try {
      const b = req.body || {};
      const docType = ['proposta', 'contrato', 'aviso'].includes(String(b.doc_type)) ? String(b.doc_type) : 'proposta';
      const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(String(b.contact_id || ''));
      if (!contact) return res.status(400).json({ ok: false, error: 'Selecione um cliente do CRM.' });

      const id = uid('prop');
      const instructions = String(b.instructions || '').trim();

      // Se houver chave BYOK, enriquece o miolo com IA usando os dados reais do CRM antes do Python montar a folha A4
      let aiScopeText = '';
      const aiCfg = getSetting('ai_config', {});
      if (aiCfg?.apiKey) {
        try {
          const dossier = JSON.parse(contact.dossier_json || '{}');
          const recentMsgs = db
            .prepare('SELECT sender, body FROM messages WHERE contact_id = ? ORDER BY created_at DESC LIMIT 12')
            .all(contact.id)
            .reverse();
          const orders = db.prepare('SELECT item_name, total_amount FROM orders WHERE contact_id = ? ORDER BY created_at DESC LIMIT 5').all(contact.id);
          const product = b.product_id ? db.prepare('SELECT * FROM products WHERE id = ?').get(String(b.product_id)) : null;
          const contextBlob = [
            `Tipo: ${docType.toUpperCase()}`,
            `Cliente: ${contact.name} | WhatsApp: ${contact.phone} | Etapa: ${contact.stage} | Nicho: ${contact.niche}`,
            dossier.summary ? `Dossiê: ${dossier.summary}` : '',
            dossier.pain ? `Dor: ${dossier.pain}` : '',
            product ? `Produto: ${product.name} (R$ ${product.price}) — ${product.description || ''}` : '',
            orders.length ? `Pedidos: ${orders.map((o) => `${o.item_name} (R$ ${o.total_amount})`).join('; ')}` : '',
            recentMsgs.length ? `Mensagens:\n${recentMsgs.map((m) => `[${m.sender}] ${m.body}`).join('\n')}` : '',
            instructions ? `Diretriz: ${instructions}` : '',
          ]
            .filter(Boolean)
            .join('\n');

          const aiOut = await callBYOK({
            system:
              'Redija o miolo objetivo em português BR para o documento comercial usando SOMENTE os dados reais fornecidos. Use parágrafos curtos e bullets (•).',
            messages: [{ role: 'user', content: contextBlob }],
            maxTokens: 600,
            telemetry: {
              module: 'documents',
              feature: 'a4_generation',
              contactId: contact?.id || null,
              contextParts: { documents: contextBlob },
            },
          });
          aiScopeText = String(aiOut?.text || '').trim();
        } catch {
          // Python montará o miolo completo direto do SQLite
        }
      }

      // O motor em Python lê SQLite. No PostgreSQL ele recebe uma cópia temporária, só com o que usa.
      const pastaTemp = USA_POSTGRES ? fs.mkdtempSync(path.join(os.tmpdir(), 'zapflow-doc-')) : null;
      // Banco da unidade atual (DB_PATH é sempre o da principal: a filial geraria com os dados da matriz).
      let bancoDoMotor;
      if (pastaTemp) {
        bancoDoMotor = path.join(pastaTemp, 'unidade.sqlite');
        const doCliente = ['contact_id', contact.id];
        db.copiarParaSqlite(bancoDoMotor, {
          settings: null,
          products: null,
          document_templates: null,
          contacts: ['id', contact.id],
          messages: doCliente,
          orders: doCliente,
          meetings: doCliente,
          proposals: doCliente,
        });
      } else {
        bancoDoMotor = db.prepare('PRAGMA database_list').all().find((x) => x.name === 'main')?.file || ':memory:';
      }

      const pyOut = await runPythonDocEngine({
        action: 'generate',
        db_path: bancoDoMotor,
        contact_id: contact.id,
        doc_type: docType,
        template_id: b.template_id || null,
        product_id: b.product_id || null,
        title: b.title || null,
        amount: b.amount !== undefined && b.amount !== '' ? Number(b.amount) : null,
        instructions,
        ai_scope_text: aiScopeText,
        doc_code: id.toUpperCase().slice(0, 12),
      }).finally(() => pastaTemp && fs.rmSync(pastaTemp, { recursive: true, force: true }));

      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO proposals (id, contact_id, product_id, doc_type, template_id, title, amount, content_md, a4_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`
      ).run(
        id,
        contact.id,
        pyOut.product_id || null,
        docType,
        pyOut.template_id || null,
        pyOut.title,
        pyOut.amount,
        pyOut.content_md,
        JSON.stringify(pyOut.a4),
        nowIso
      );

      if (docType === 'proposta') {
        db.prepare("UPDATE contacts SET stage = 'proposta', deal_value = ? WHERE id = ? AND stage NOT IN ('fechado','perdido')").run(pyOut.amount, contact.id);
      }

      const saved = db.prepare('SELECT p.*, c.name as contact_name FROM proposals p LEFT JOIN contacts c ON c.id = p.contact_id WHERE p.id = ?').get(id);
      res.status(201).json({
        ok: true,
        engine: 'python3',
        proposal: { ...saved },
        usedTemplate: pyOut.template_name || null,
        crmStats: pyOut.crm_stats || null,
        usedAi: Boolean(aiScopeText),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Falha ao gerar documento via Python.' });
    }
  });
}
