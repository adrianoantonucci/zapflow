/**
 * ZapFlow Rastreamento 3.0 — Schema SQLite, Migração Idempotente,
 * Modelo Independente de Campanhas, SDK Universal, Identidade,
 * Atribuição Multitoque, Funil, Financeiro, Vazamentos e Conversões.
 */
import crypto from 'node:crypto';
import { db, getSetting, setSetting, uid, aoAbrirUnidade, naRequisicao, localDate } from './db.mjs';
import { contatoPorTelefone } from './telefone.mjs';

// ============================================================================
// 1. SCHEMA SQLITE 3.0 (Compatível e Idempotente)
// ============================================================================
export function initTrackingV3Schema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_links (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT '',
      medium TEXT NOT NULL DEFAULT '',
      campaign TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      term TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      investment REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tracking_clicks (
      id TEXT PRIMARY KEY,
      link_id TEXT,
      ref TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL DEFAULT '',
      medium TEXT NOT NULL DEFAULT '',
      campaign TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      term TEXT NOT NULL DEFAULT '',
      gclid TEXT NOT NULL DEFAULT '',
      fbclid TEXT NOT NULL DEFAULT '',
      referrer TEXT NOT NULL DEFAULT '',
      landing TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      contact_id TEXT,
      attributed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_clicks_created ON tracking_clicks(created_at);
    CREATE INDEX IF NOT EXISTS idx_clicks_contact ON tracking_clicks(contact_id);
  `);

  const CONTACT_COLUMNS = [
    'email', 'doc', 'city', 'notes',
    'origin_source', 'origin_medium', 'origin_campaign', 'origin_content', 'origin_term',
    'origin_gclid', 'origin_ref', 'origin_at',
  ];
  for (const col of CONTACT_COLUMNS) {
    try { db.exec(`ALTER TABLE contacts ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`); } catch {}
  }


  db.exec(`
    CREATE TABLE IF NOT EXISTS ad_accounts (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      external_account_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'BRL',
      timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
      status TEXT NOT NULL DEFAULT 'disconnected',
      capabilities_json TEXT NOT NULL DEFAULT '{}',
      config_json TEXT NOT NULL DEFAULT '{}',
      last_sync_at TEXT,
      next_sync_at TEXT,
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      account_id TEXT,
      provider TEXT NOT NULL DEFAULT 'manual',
      external_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      objective TEXT NOT NULL DEFAULT 'leads',
      status TEXT NOT NULL DEFAULT 'active',
      budget REAL NOT NULL DEFAULT 0,
      spend REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'BRL',
      start_date TEXT NOT NULL DEFAULT '',
      end_date TEXT NOT NULL DEFAULT '',
      utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      data_source TEXT NOT NULL DEFAULT 'manual',
      is_paid INTEGER NOT NULL DEFAULT 1,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_campaigns_provider ON campaigns(provider, status);
    CREATE INDEX IF NOT EXISTS idx_campaigns_utm ON campaigns(utm_source, utm_campaign);

    CREATE TABLE IF NOT EXISTS campaign_dimensions (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      dim_type TEXT NOT NULL,
      external_id TEXT NOT NULL DEFAULT '',
      parent_id TEXT,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      spend REAL NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      conversions REAL NOT NULL DEFAULT 0,
      reported_revenue REAL NOT NULL DEFAULT 0,
      import_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cdim_camp ON campaign_dimensions(campaign_id, dim_type);

    CREATE TABLE IF NOT EXISTS report_metric_history (
      metric_id TEXT NOT NULL, replaced_by TEXT NOT NULL, snapshot TEXT NOT NULL,
      PRIMARY KEY(metric_id,replaced_by)
    );
    CREATE TABLE IF NOT EXISTS campaign_metrics (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      dim_id TEXT,
      metric_date TEXT NOT NULL,
      granularity TEXT NOT NULL DEFAULT 'daily',
      source TEXT NOT NULL DEFAULT 'manual',
      currency TEXT NOT NULL DEFAULT 'BRL',
      spend REAL NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      conversions REAL NOT NULL DEFAULT 0,
      reported_revenue REAL NOT NULL DEFAULT 0,
      import_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cmetrics_camp_date ON campaign_metrics(campaign_id, metric_date, granularity);
    CREATE INDEX IF NOT EXISTS idx_cmetrics_import ON campaign_metrics(import_id);

    CREATE TABLE IF NOT EXISTS tracking_sites (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domain TEXT NOT NULL,
      public_key TEXT NOT NULL UNIQUE,
      allowed_origins TEXT NOT NULL DEFAULT '*',
      allowed_forms_json TEXT NOT NULL DEFAULT '[]',
      consent_mode INTEGER NOT NULL DEFAULT 1,
      active INTEGER NOT NULL DEFAULT 1,
      last_event_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tracking_events (
      id TEXT PRIMARY KEY,
      site_id TEXT,
      event_id TEXT NOT NULL UNIQUE,
      visitor_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      touchpoint_id TEXT NOT NULL DEFAULT '',
      campaign_id TEXT,
      external_campaign_id TEXT NOT NULL DEFAULT '',
      ad_group_id TEXT NOT NULL DEFAULT '',
      ad_id TEXT NOT NULL DEFAULT '',
      contact_id TEXT,
      conversation_id TEXT NOT NULL DEFAULT '',
      agent_id TEXT NOT NULL DEFAULT '',
      proposal_id TEXT NOT NULL DEFAULT '',
      order_id TEXT NOT NULL DEFAULT '',
      payment_id TEXT NOT NULL DEFAULT '',
      event_name TEXT NOT NULL,
      event_source TEXT NOT NULL DEFAULT 'captured',
      is_test INTEGER NOT NULL DEFAULT 0,
      utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '',
      utm_campaign TEXT NOT NULL DEFAULT '',
      utm_content TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '',
      gclid TEXT NOT NULL DEFAULT '',
      gbraid TEXT NOT NULL DEFAULT '',
      wbraid TEXT NOT NULL DEFAULT '',
      fbclid TEXT NOT NULL DEFAULT '',
      ttclid TEXT NOT NULL DEFAULT '',
      msclkid TEXT NOT NULL DEFAULT '',
      page_url TEXT NOT NULL DEFAULT '',
      referrer TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tevt_contact ON tracking_events(contact_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tevt_visitor ON tracking_events(visitor_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tevt_camp ON tracking_events(campaign_id, event_name);
    CREATE INDEX IF NOT EXISTS idx_tevt_created ON tracking_events(created_at, is_test);

    CREATE TABLE IF NOT EXISTS contact_touchpoints (
      id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '',
      campaign_id TEXT,
      channel TEXT NOT NULL DEFAULT 'direct',
      source TEXT NOT NULL DEFAULT '',
      medium TEXT NOT NULL DEFAULT '',
      campaign TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      term TEXT NOT NULL DEFAULT '',
      click_token TEXT NOT NULL DEFAULT '',
      gclid TEXT NOT NULL DEFAULT '',
      fbclid TEXT NOT NULL DEFAULT '',
      ttclid TEXT NOT NULL DEFAULT '',
      msclkid TEXT NOT NULL DEFAULT '',
      attribution_quality TEXT NOT NULL DEFAULT 'unknown',
      provenance TEXT NOT NULL DEFAULT 'system',
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ctp_contact ON contact_touchpoints(contact_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_ctp_camp ON contact_touchpoints(campaign_id);

    CREATE TABLE IF NOT EXISTS reconciliation_queue (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      contact_id TEXT,
      visitor_id TEXT NOT NULL DEFAULT '',
      candidate_campaign_id TEXT,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS report_imports (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      file_hash TEXT NOT NULL,
      format TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'other',
      language TEXT NOT NULL DEFAULT 'pt-BR',
      currency TEXT NOT NULL DEFAULT 'BRL',
      granularity TEXT NOT NULL DEFAULT 'aggregate',
      period_start TEXT NOT NULL DEFAULT '',
      period_end TEXT NOT NULL DEFAULT '',
      mapping_json TEXT NOT NULL DEFAULT '{}',
      valid_rows INTEGER NOT NULL DEFAULT 0,
      invalid_rows INTEGER NOT NULL DEFAULT 0,
      duplicate_rows INTEGER NOT NULL DEFAULT 0,
      warnings_json TEXT NOT NULL DEFAULT '[]',
      affected_campaigns_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'committed',
      created_at TEXT NOT NULL,
      reverted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS import_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'other',
      mapping_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_runs (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'incremental',
      period_start TEXT NOT NULL DEFAULT '',
      period_end TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running',
      campaigns_synced INTEGER NOT NULL DEFAULT 0,
      metrics_synced INTEGER NOT NULL DEFAULT 0,
      error_message TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS conversion_queue (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      account_id TEXT,
      event_name TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      order_id TEXT,
      proposal_id TEXT,
      click_id_type TEXT NOT NULL DEFAULT '',
      click_id_value TEXT NOT NULL DEFAULT '',
      value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'BRL',
      event_time TEXT NOT NULL,
      dedup_id TEXT NOT NULL UNIQUE,
      consent_granted INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      response_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
  `);

  // Colunas aditivas compatíveis nas tabelas legadas (sem quebrar nada existente)
  const alters = [
    "ALTER TABLE tracking_links ADD COLUMN campaign_id TEXT",
    "ALTER TABLE tracking_clicks ADD COLUMN campaign_id TEXT",
    "ALTER TABLE tracking_clicks ADD COLUMN gbraid TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tracking_clicks ADD COLUMN wbraid TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tracking_clicks ADD COLUMN ttclid TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tracking_clicks ADD COLUMN msclkid TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tracking_clicks ADD COLUMN visitor_id TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'pending'",
    "ALTER TABLE orders ADD COLUMN paid_at TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE orders ADD COLUMN refunded_amount REAL NOT NULL DEFAULT 0",
    "ALTER TABLE orders ADD COLUMN refunded_at TEXT NOT NULL DEFAULT ''",
  ];
  for (const sql of alters) {
    try { db.exec(sql); } catch {}
  }
}

export function isPaidOrigin(source = '', medium = '', gclid = '', fbclid = '', ttclid = '', msclkid = '') {
  const s = String(source || '').toLowerCase();
  const m = String(medium || '').toLowerCase();
  if (gclid || fbclid || ttclid || msclkid) return true;
  if (/cpc|ppc|paid|ads|pago|cpm|display|sponsored|social_paid/.test(m)) return true;
  if (/(google_ads|meta_ads|tiktok_ads|microsoft_ads|bing_ads)/.test(s)) return true;
  return false;
}

export function normalizeProvider(source = '', medium = '', gclid = '', fbclid = '', ttclid = '', msclkid = '') {
  const s = String(source || '').toLowerCase();
  const m = String(medium || '').toLowerCase();
  if (gclid || (s.includes('google') && /cpc|ppc|paid|ads|pago|display/.test(m)) || s === 'google_ads') return 'google_ads';
  if (fbclid || ((s.includes('meta') || s.includes('facebook') || s.includes('instagram') || s === 'fb' || s === 'ig') && /cpc|ppc|paid|ads|pago|cpm/.test(m)) || s === 'meta_ads') return 'meta_ads';
  if (ttclid || (s.includes('tiktok') && /cpc|ppc|paid|ads|pago|cpm/.test(m)) || s === 'tiktok_ads') return 'tiktok_ads';
  if (msclkid || s.includes('bing') || s.includes('microsoft')) return 'microsoft_ads';
  if (s.includes('ga4') || s.includes('analytics')) return 'ga4';
  if (isPaidOrigin(s, m)) return 'other_paid';
  return 'organic';
}

// ============================================================================
// 2. MIGRAÇÃO IDEMPOTENTE: LINKS & CONTATOS -> CAMPANHAS & TOUCHPOINTS
// ============================================================================
export function migrateLegacyTrackingToV3() {
  initTrackingV3Schema();
  const now = new Date().toISOString();

  // 2.1 Migrar tracking_links sem campaign_id para campanhas independentes
  const orphanLinks = db.prepare(`SELECT * FROM tracking_links WHERE campaign_id IS NULL OR campaign_id = ''`).all();
  for (const lnk of orphanLinks) {
    const paid = isPaidOrigin(lnk.source, lnk.medium);
    const provider = normalizeProvider(lnk.source, lnk.medium);
    const utmCamp = (lnk.campaign || lnk.name || lnk.slug).trim();
    const utmSrc = (lnk.source || '').trim().toLowerCase();
    const utmMed = (lnk.medium || '').trim().toLowerCase();

    let camp = db
      .prepare('SELECT id FROM campaigns WHERE LOWER(utm_source) = ? AND LOWER(utm_campaign) = ? LIMIT 1')
      .get(utmSrc, utmCamp.toLowerCase());

    if (!camp) {
      const cid = uid('cmp');
      db.prepare(
        `INSERT INTO campaigns (id, provider, name, objective, status, budget, spend, currency, utm_source, utm_medium, utm_campaign, data_source, is_paid, created_at, updated_at)
         VALUES (?, ?, ?, 'leads', ?, 0, ?, 'BRL', ?, ?, ?, 'migrated_link', ?, ?, ?)`
      ).run(
        cid,
        paid ? provider : 'organic',
        lnk.campaign || lnk.name,
        lnk.active ? 'active' : 'paused',
        Number(lnk.investment || 0),
        utmSrc,
        utmMed,
        utmCamp,
        paid ? 1 : 0,
        lnk.created_at || now,
        now
      );
      camp = { id: cid };
    } else if (Number(lnk.investment || 0) > 0) {
      // Não duplica se já migrado: só vincula o link
    }
    db.prepare('UPDATE tracking_links SET campaign_id = ? WHERE id = ?').run(camp.id, lnk.id);
    db.prepare(`UPDATE tracking_clicks SET campaign_id = ? WHERE link_id = ? AND (campaign_id IS NULL OR campaign_id = '')`).run(camp.id, lnk.id);
  }

  // 2.2 Migrar contatos com origem registrada para contact_touchpoints (sem criar eventos fictícios)
  const contacts = db.prepare("SELECT * FROM contacts WHERE origin_source != '' OR origin_ref != ''").all();
  for (const c of contacts) {
    const exists = db.prepare('SELECT 1 FROM contact_touchpoints WHERE contact_id = ? LIMIT 1').get(c.id);
    if (exists) continue;
    const paid = isPaidOrigin(c.origin_source, c.origin_medium, c.origin_gclid);
    const utmSrc = String(c.origin_source || '').toLowerCase();
    const utmCamp = String(c.origin_campaign || '').trim();
    let camp = null;
    if (utmCamp) {
      camp = db
        .prepare(`SELECT id FROM campaigns WHERE LOWER(utm_campaign) = ? AND (LOWER(utm_source) = ? OR ? = '') LIMIT 1`)
        .get(utmCamp.toLowerCase(), utmSrc, utmSrc);
    }
    // Só cria campanha automaticamente se for paga e tiver nome de campanha
    if (!camp && paid && utmCamp) {
      const cid = uid('cmp');
      db.prepare(
        `INSERT INTO campaigns (id, provider, name, objective, status, spend, utm_source, utm_medium, utm_campaign, data_source, is_paid, created_at, updated_at)
         VALUES (?, ?, ?, 'leads', 'active', 0, ?, ?, ?, 'migrated_contact', 1, ?, ?)`
      ).run(cid, normalizeProvider(c.origin_source, c.origin_medium, c.origin_gclid), utmCamp, utmSrc, String(c.origin_medium || '').toLowerCase(), utmCamp, c.created_at || now, now);
      camp = { id: cid };
    }
    const quality = c.origin_ref || c.origin_gclid ? 'confirmed_id' : c.origin_source ? 'declared' : 'unknown';
    db.prepare(
      `INSERT INTO contact_touchpoints (id, contact_id, campaign_id, channel, source, medium, campaign, content, term, click_token, gclid, attribution_quality, provenance, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'legacy_migration', ?, ?)`
    ).run(
      uid('tp'),
      c.id,
      camp?.id || null,
      normalizeProvider(c.origin_source, c.origin_medium, c.origin_gclid),
      utmSrc,
      String(c.origin_medium || '').toLowerCase(),
      utmCamp,
      String(c.origin_content || ''),
      String(c.origin_term || ''),
      String(c.origin_ref || ''),
      String(c.origin_gclid || ''),
      quality,
      c.origin_at || c.created_at || now,
      now
    );
  }
}

// ============================================================================
// 3. IDENTITY RESOLUTION & TOUCHPOINTS (SEM SOBRESCREVER 1ª ORIGEM)
// ============================================================================
const SENSITIVE_KEY_RE = /(pass|senha|secret|token|cvv|card|cartao|credit|cpf_raw|bank)/i;

export function sanitizePayload(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 500);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function resolveCampaignId({ campaignId, utmSource = '', utmMedium = '', utmCampaign = '', externalCampaignId = '', provider = '' } = {}) {
  if (campaignId) {
    const hit = db.prepare('SELECT id FROM campaigns WHERE id = ?').get(campaignId);
    if (hit) return hit.id;
  }
  if (externalCampaignId) {
    const rows = db.prepare("SELECT id FROM campaigns WHERE external_id=? AND (?='' OR provider=?) LIMIT 2").all(externalCampaignId,provider,provider);
    return rows.length === 1 ? rows[0].id : null;
  }
  if (utmCampaign) {
    const rows = db.prepare(`SELECT id FROM campaigns WHERE (LOWER(utm_campaign)=LOWER(?) OR LOWER(name)=LOWER(?))
      AND (?='' OR LOWER(utm_source)=LOWER(?)) LIMIT 2`).all(utmCampaign,utmCampaign,utmSource,utmSource);
    return rows.length === 1 ? rows[0].id : null;
  }
  return null;
}

export function recordTouchpoint({
  contactId,
  visitorId = '',
  sessionId = '',
  clickId = '',
  campaignId = null,
  source = '',
  medium = '',
  campaign = '',
  content = '',
  term = '',
  clickToken = '',
  gclid = '',
  fbclid = '',
  ttclid = '',
  msclkid = '',
  quality = 'declared',
  provenance = 'sdk',
  occurredAt = new Date().toISOString(),
}) {
  if (!contactId) return null;
  const resolvedCampId =
    campaignId ||
    resolveCampaignId({ utmSource: source, utmMedium: medium, utmCampaign: campaign });
  const channel = normalizeProvider(source, medium, gclid, fbclid, ttclid, msclkid);

  // Deduplicação de touchpoint idêntico na mesma janela de 10 minutos
  const dup = db
    .prepare(
      `SELECT id FROM contact_touchpoints
       WHERE contact_id = ? AND LOWER(source) = LOWER(?) AND LOWER(campaign) = LOWER(?) AND click_token = ?
         AND ABS(strftime('%s', occurred_at) - strftime('%s', ?)) < 600
       LIMIT 1`
    )
    .get(contactId, source, campaign, clickToken, occurredAt);
  if (dup) return dup.id;

  const id = uid('tp');
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO contact_touchpoints (id, contact_id, visitor_id, session_id, click_id, campaign_id, channel, source, medium, campaign, content, term, click_token, gclid, fbclid, ttclid, msclkid, attribution_quality, provenance, occurred_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    contactId,
    visitorId,
    sessionId,
    clickId,
    resolvedCampId,
    channel,
    String(source || '').toLowerCase(),
    String(medium || '').toLowerCase(),
    String(campaign || ''),
    String(content || ''),
    String(term || ''),
    String(clickToken || ''),
    String(gclid || ''),
    String(fbclid || ''),
    String(ttclid || ''),
    String(msclkid || ''),
    quality,
    provenance,
    occurredAt,
    now
  );

  // Preserva a primeira origem no registro contacts — NUNCA sobrescreve se já existir!
  const cur = db.prepare('SELECT origin_source, origin_ref FROM contacts WHERE id = ?').get(contactId);
  if (cur && !cur.origin_source && !cur.origin_ref && (source || clickToken || gclid || fbclid)) {
    db.prepare(
      `UPDATE contacts SET origin_source = ?, origin_medium = ?, origin_campaign = ?, origin_content = ?, origin_term = ?, origin_gclid = ?, origin_ref = ?, origin_at = ? WHERE id = ?`
    ).run(
      String(source || '').toLowerCase(),
      String(medium || '').toLowerCase(),
      String(campaign || ''),
      String(content || ''),
      String(term || ''),
      String(gclid || fbclid || ttclid || msclkid || ''),
      String(clickToken || ''),
      occurredAt,
      contactId
    );
  }
  return id;
}

export function linkVisitorToContact({ visitorId, phone = '', email = '', name = '', contactId = null, provenance = 'sdk_identify', verificado = true }) {
  let contact = null;
  if (contactId) {
    contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contactId);
  }
  // Identificação que veio de um site, sem assinatura: qualquer um manda qualquer telefone.
  // Ela cria lead novo (com o nome marcado como "não conferido"), mas não assume um contato que
  // já existe: isso vira um item para a equipe conferir no Rastreamento.
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(0, 20);
  const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 120);
  const cleanName = String(name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60);
  if (!verificado && !contact && (cleanPhone || cleanEmail)) {
    const existente = db.prepare('SELECT id FROM contacts WHERE (? != \'\' AND phone = ?) OR (? != \'\' AND LOWER(email) = ?) LIMIT 1').get(cleanPhone, cleanPhone, cleanEmail, cleanEmail);
    if (existente) {
      const ja = db.prepare("SELECT id FROM reconciliation_queue WHERE kind='identity_hint' AND visitor_id=? AND status='open'").get(visitorId);
      if (!ja) {
        db.prepare("INSERT INTO reconciliation_queue(id,kind,status,visitor_id,details_json,created_at) VALUES(?,'identity_hint','open',?,?,?)")
          .run(uid('rec'), visitorId, JSON.stringify({ candidateContacts: [existente.id], nomeInformado: cleanName, origem: 'site sem assinatura' }), new Date().toISOString());
      }
      return null;
    }
  }
  if (!contact && cleanPhone && cleanEmail) {
    const conflicting = db.prepare('SELECT id FROM contacts WHERE phone=? OR LOWER(email)=? LIMIT 2').all(cleanPhone,cleanEmail);
    if (conflicting.length > 1) {
      const existed = db.prepare("SELECT id FROM reconciliation_queue WHERE kind='identity_conflict' AND visitor_id=? AND status='open'").get(visitorId);
      if (!existed) db.prepare("INSERT INTO reconciliation_queue(id,kind,status,visitor_id,details_json,created_at) VALUES(?,'identity_conflict','open',?,?,?)")
        .run(uid('rec'),visitorId,JSON.stringify({candidateContacts:conflicting.map(c=>c.id)}),new Date().toISOString());
      return null;
    }
  }
  if (!contact && cleanPhone) {
    contact = contatoPorTelefone(db, cleanPhone);
  }
  if (!contact && cleanEmail) {
    contact = db.prepare('SELECT * FROM contacts WHERE LOWER(email) = ?').get(cleanEmail);
  }
  if (!contact && (cleanPhone || cleanEmail)) {
    const id = uid('cnt');
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO contacts (id, name, phone, email, stage, niche, deal_value, dossier_json, last_message_at, created_at)
       VALUES (?, ?, ?, ?, 'novo', 'geral', 0, ?, ?, ?)`
    ).run(id, cleanName || cleanEmail || cleanPhone, cleanPhone || `web_${id.slice(-6)}`, cleanEmail, verificado ? '{}' : JSON.stringify({ nomeNaoConferido: true }), now, now);
    contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
  }
  if (!contact) return null;

  // Liga todos os eventos anônimos desse visitor_id a este contato e promove touchpoints confiáveis
  if (visitorId) {
    db.prepare("UPDATE tracking_events SET contact_id = ? WHERE visitor_id = ? AND (contact_id IS NULL OR contact_id = '')").run(contact.id, visitorId);
    const visitorEvents = db
      .prepare("SELECT * FROM tracking_events WHERE visitor_id = ? AND is_test = 0 AND (utm_source != '' OR gclid != '' OR fbclid != '' OR ttclid != '' OR msclkid != '') ORDER BY created_at ASC")
      .all(visitorId);
    for (const ev of visitorEvents) {
      recordTouchpoint({
        contactId: contact.id,
        visitorId,
        sessionId: ev.session_id,
        clickId: ev.click_id,
        campaignId: ev.campaign_id,
        source: ev.utm_source,
        medium: ev.utm_medium,
        campaign: ev.utm_campaign,
        content: ev.utm_content,
        term: ev.utm_term,
        gclid: ev.gclid,
        fbclid: ev.fbclid,
        ttclid: ev.ttclid,
        msclkid: ev.msclkid,
        quality: ev.gclid || ev.fbclid || ev.ttclid || ev.msclkid || ev.click_id ? 'confirmed_id' : 'inferred',
        provenance,
        occurredAt: ev.created_at,
      });
    }
  }
  return contact;
}

// ============================================================================
// 4. ATTRIBUTION ENGINE MULTITOQUE (8 MODELOS + JANELA CONFIGURÁVEL)
// ============================================================================
export const ATTRIBUTION_MODELS = [
  'first_touch',
  'last_touch',
  'last_paid',
  'last_non_direct',
  'linear',
  'time_decay',
  'assisted',
  'manual',
];

function getOrderNetRevenue(order) {
  const gross = Number(order.total_amount || 0);
  const refunded = Number(order.refunded_amount || 0);
  return Math.max(0, gross - refunded);
}

function isOrderPaid(order) {
  if (order.payment_status === 'paid' || order.payment_status === 'confirmed' || order.paid_at) return true;
  if (order.op_stage && ['pago'].includes(String(order.op_stage).toLowerCase())) return true;
  return false;
}

export function computeAttribution(opcoes = {}) {
  return naRequisicao(`atribuicao:${JSON.stringify(opcoes)}`, () => computeAttributionAgora(opcoes));
}

function computeAttributionAgora({ model = 'last_non_direct', windowDays = 30, halfLifeDays = 7, sinceIso = null, untilIso = null } = {}) {
  const safeModel = ATTRIBUTION_MODELS.includes(model) ? model : 'last_non_direct';
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at ASC').all().map((r) => ({ ...r }));
  // Daqui o contato só dá o nome: ler as 60 colunas de 10 mil clientes custava meio segundo.
  const contacts = db.prepare('SELECT id, name FROM contacts').all();
  const touchpoints = db.prepare('SELECT * FROM contact_touchpoints ORDER BY occurred_at ASC').all().map((r) => ({ ...r }));
  const campaigns = db.prepare('SELECT * FROM campaigns').all().map((r) => ({ ...r }));

  const contactById = new Map(contacts.map((c) => [c.id, c]));
  const campById = new Map(campaigns.map((c) => [c.id, c]));
  const tpsByContact = new Map();
  for (const tp of touchpoints) {
    if (!tpsByContact.has(tp.contact_id)) tpsByContact.set(tp.contact_id, []);
    tpsByContact.get(tp.contact_id).push(tp);
  }

  // Classificar primeira compra vs recompra por contato
  const seenBuyer = new Set();
  const byCampaign = new Map();
  const ensureCampBucket = (campId, fallbackName = 'Sem campanha', provider = 'organic') => {
    const key = campId || `unassigned:${fallbackName}`;
    if (!byCampaign.has(key)) {
      const cObj = campId ? campById.get(campId) : null;
      byCampaign.set(key, {
        campaignId: campId || null,
        name: cObj?.name || fallbackName,
        provider: cObj?.provider || provider,
        attributedOrders: 0,
        attributedRevenue: 0,
        receivedRevenue: 0,
        netRevenue: 0,
        refundedAmount: 0,
        firstPurchases: 0,
        repeatPurchases: 0,
        assistedSales: 0,
      });
    }
    return byCampaign.get(key);
  };

  let totalGrossRevenue = 0;
  let totalReceivedRevenue = 0;
  let totalNetRevenue = 0;
  let totalRefunded = 0;
  let unattributedOrders = 0;
  let unattributedRevenue = 0;
  const orderCredits = [];

  for (const ord of orders) {
    const ordTime = new Date(ord.created_at).getTime();
    if (sinceIso && ord.created_at < sinceIso) continue;
    if (untilIso && ord.created_at > untilIso) continue;

    const gross = Number(ord.total_amount || 0);
    const refunded = Number(ord.refunded_amount || 0);
    const net = getOrderNetRevenue(ord);
    const paid = isOrderPaid(ord);
    const received = paid ? net : 0;

    totalGrossRevenue += gross;
    totalRefunded += refunded;
    totalNetRevenue += net;
    totalReceivedRevenue += received;

    const cid = ord.contact_id;
    const isRepeat = cid ? seenBuyer.has(cid) : false;
    if (cid) seenBuyer.add(cid);

    const rawTps = cid ? tpsByContact.get(cid) || [] : [];
    let eligible = rawTps.filter((tp) => {
      const tpTime = new Date(tp.occurred_at).getTime();
      if (Number.isNaN(tpTime) || Number.isNaN(ordTime)) return false;
      if (tpTime > ordTime) return false;
      return (ordTime - tpTime) <= windowDays * 86400000;
    });

    if (safeModel === 'manual') eligible = eligible.filter(tp => tp.attribution_quality === 'manual');
    if (safeModel === 'last_paid') eligible = eligible.filter(tp => isPaidOrigin(tp.source,tp.medium,tp.gclid,tp.fbclid,tp.ttclid,tp.msclkid));
    eligible = eligible.filter(tp => campById.has(tp.campaign_id));
    if (!eligible.length) {
      unattributedOrders++;
      unattributedRevenue += net;
      orderCredits.push({ orderId: ord.id, contactId: cid || null, net, received, isRepeat, credits: [] });
      continue;
    }

    let weights = [];
    if (safeModel === 'first_touch') {
      weights = [{ tp: eligible[0], weight: 1 }];
    } else if (safeModel === 'last_touch') {
      weights = [{ tp: eligible[eligible.length - 1], weight: 1 }];
    } else if (safeModel === 'last_paid') {
      const paidTps = eligible.filter((tp) => isPaidOrigin(tp.source, tp.medium, tp.gclid, tp.fbclid, tp.ttclid, tp.msclkid));
      const pick = paidTps.length ? paidTps[paidTps.length - 1] : eligible[eligible.length - 1];
      weights = [{ tp: pick, weight: 1 }];
    } else if (safeModel === 'last_non_direct') {
      const nonDirect = eligible.filter((tp) => tp.channel !== 'direct' && tp.source);
      const pick = nonDirect.length ? nonDirect[nonDirect.length - 1] : eligible[eligible.length - 1];
      weights = [{ tp: pick, weight: 1 }];
    } else if (safeModel === 'manual') {
      const manualTps = eligible.filter((tp) => tp.attribution_quality === 'manual');
      const pick = manualTps.length ? manualTps[manualTps.length - 1] : eligible[eligible.length - 1];
      weights = [{ tp: pick, weight: 1 }];
    } else if (safeModel === 'linear') {
      const w = 1 / eligible.length;
      weights = eligible.map((tp) => ({ tp, weight: w }));
    } else if (safeModel === 'time_decay') {
      const rawW = eligible.map((tp) => {
        const ageDays = Math.max(0, (ordTime - new Date(tp.occurred_at).getTime()) / 86400000);
        return Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
      });
      const sumW = rawW.reduce((s, x) => s + x, 0) || 1;
      weights = eligible.map((tp, i) => ({ tp, weight: rawW[i] / sumW }));
    } else if (safeModel === 'assisted') {
      // Último touch recebe 60%, assistentes dividem 40% (se só 1 touch, 100%)
      if (eligible.length === 1) {
        weights = [{ tp: eligible[0], weight: 1 }];
      } else {
        const assistW = 0.4 / (eligible.length - 1);
        weights = eligible.map((tp, i) => ({ tp, weight: i === eligible.length - 1 ? 0.6 : assistW }));
      }
    }

    // Garantia matemática: soma de pesos <= 1.0000 (nunca supera 100% por venda)
    const sumCheck = weights.reduce((s, x) => s + x.weight, 0);
    if (sumCheck > 1.0001) {
      weights = weights.map((x) => ({ ...x, weight: x.weight / sumCheck }));
    }

    const credits = [];
    for (let i = 0; i < weights.length; i++) {
      const { tp, weight } = weights[i];
      const b = ensureCampBucket(tp.campaign_id, tp.campaign || tp.source || 'Direto', tp.channel);
      b.attributedOrders += weight;
      b.attributedRevenue += gross * weight;
      b.receivedRevenue += received * weight;
      b.netRevenue += net * weight;
      b.refundedAmount += refunded * weight;
      if (isRepeat) b.repeatPurchases += weight;
      else b.firstPurchases += weight;
      if (eligible.length > 1 && i < eligible.length - 1) b.assistedSales += 1;
      credits.push({
        campaignId: tp.campaign_id,
        campaignName: b.name,
        source: tp.source,
        weight: Number(weight.toFixed(4)),
        netRevenue: Number((net * weight).toFixed(2)),
        quality: tp.attribution_quality,
      });
    }
    orderCredits.push({
      orderId: ord.id,
      contactId: cid || null,
      contactName: (cid && contactById.get(cid)?.name) || ord.customer_name,
      net,
      received,
      isRepeat,
      credits,
    });
  }

  return {
    model: safeModel,
    windowDays,
    totals: {
      orders: orders.length,
      grossRevenue: Number(totalGrossRevenue.toFixed(2)),
      receivedRevenue: Number(totalReceivedRevenue.toFixed(2)),
      netRevenue: Number(totalNetRevenue.toFixed(2)),
      refundedAmount: Number(totalRefunded.toFixed(2)),
      unattributedOrders,
      unattributedRevenue: Number(unattributedRevenue.toFixed(2)),
    },
    byCampaign: [...byCampaign.values()]
      .map((x) => ({
        ...x,
        attributedOrders: Number(x.attributedOrders.toFixed(2)),
        attributedRevenue: Number(x.attributedRevenue.toFixed(2)),
        receivedRevenue: Number(x.receivedRevenue.toFixed(2)),
        netRevenue: Number(x.netRevenue.toFixed(2)),
        refundedAmount: Number(x.refundedAmount.toFixed(2)),
        firstPurchases: Number(x.firstPurchases.toFixed(2)),
        repeatPurchases: Number(x.repeatPurchases.toFixed(2)),
      }))
      .sort((a, b) => b.netRevenue - a.netRevenue),
    orderCredits,
  };
}

// ============================================================================
// 5. FUNIL INVESTIGÁVEL, FINANCEIRO, VAZAMENTOS, COORTES, DIVERGÊNCIAS E SIMULADOR
// ============================================================================
// Uma série por campanha e moeda. Totais da API têm prioridade sobre totais e recortes importados.
export function dailyCampaignSeries(campaignId=null,days=30) {
  return db.prepare(`WITH ranked AS (
    SELECT m.*, DENSE_RANK() OVER (PARTITION BY m.campaign_id,m.metric_date,m.currency ORDER BY
      CASE WHEN m.source='api_sync' THEN 0 WHEN m.dim_id IS NULL THEN 1 WHEN d.dim_type='ad_group' THEN 2
      WHEN d.dim_type='ad' THEN 3 WHEN d.dim_type='keyword' THEN 4 ELSE 5 END) AS priority
    FROM campaign_metrics m LEFT JOIN campaign_dimensions d ON d.id=m.dim_id
    WHERE m.granularity='daily' AND m.source!='api_dimension' AND (? IS NULL OR m.campaign_id=?)
      AND m.metric_date BETWEEN date('now',?) AND date('now')
  ) SELECT campaign_id,metric_date,currency,SUM(spend) spend,SUM(clicks) clicks,SUM(impressions) impressions,
    SUM(conversions) conversions FROM ranked WHERE priority=1 GROUP BY campaign_id,metric_date,currency ORDER BY metric_date`)
    .all(campaignId,campaignId,'-'+(Math.min(365,Math.max(1,Number(days)||30))-1)+' days');
}

export function campaignChanges(series) {
  const groups = Map.groupBy(series,r=>r.campaign_id+'|'+r.currency);
  const today = localDate();
  const cutoff = n => new Date(Date.parse(today)-n*86400000).toISOString().slice(0,10);
  const results=[];
  for (const rows of groups.values()) {
    const old=rows.filter(r=>r.metric_date>=cutoff(14) && r.metric_date<cutoff(7));
    const recent=rows.filter(r=>r.metric_date>=cutoff(7) && r.metric_date<today);
    if (recent.length!==7 || old.length!==7) continue;
    const sum=(list,key)=>list.reduce((n,r)=>n+r[key],0);
    if (Math.min(sum(old,'clicks'),sum(recent,'clicks'))<30) continue;
    for (const metric of ['spend','cpc','conversionRate']) {
      const calc = week => metric==='spend' ? sum(week,'spend') : sum(week,metric==='cpc'?'spend':'conversions')/sum(week,'clicks');
      const before=calc(old),after=calc(recent);
      if (before>0 && Math.abs(after/before-1)>=0.3) results.push({campaignId:rows[0].campaign_id,metric,before,after,changePct:Math.round(100*(after/before-1))});
    }
  }
  return results;
}

export function getCampaignSpendAndPlatformMetrics(campaignId) {
  // Regra anti-dupla-contabilização: se houver métricas diárias (granularity='daily'), usa a soma diária;
  // caso contrário, usa a métrica agregada mais recente; se não houver nenhuma, usa campaigns.spend manual.
  const daily = db
    .prepare(
      `SELECT COALESCE(SUM(spend),0) as spend, COALESCE(SUM(impressions),0) as impressions,
              COALESCE(SUM(clicks),0) as clicks, COALESCE(SUM(conversions),0) as conversions,
              COALESCE(SUM(reported_revenue),0) as reported_revenue, COUNT(*) as rows
       FROM campaign_metrics m WHERE campaign_id = ? AND granularity = 'daily' AND source!='api_dimension'
       AND (source='api_sync' OR NOT EXISTS (SELECT 1 FROM campaign_metrics a WHERE a.campaign_id=m.campaign_id AND a.metric_date=m.metric_date AND a.source='api_sync'))
       AND (dim_id IS NULL OR NOT EXISTS (SELECT 1 FROM campaign_metrics t WHERE t.campaign_id=m.campaign_id AND t.metric_date=m.metric_date AND t.dim_id IS NULL AND t.granularity='daily'))`
    )
    .get(campaignId);
  if (daily && daily.rows > 0) {
    return {
      spend: Number(daily.spend || 0),
      impressions: Number(daily.impressions || 0),
      clicks: Number(daily.clicks || 0),
      reportedConversions: Number(daily.conversions || 0),
      reportedRevenue: Number(daily.reported_revenue || 0),
      metricSource: 'daily_metrics',
    };
  }
  const agg = db
    .prepare(
      `SELECT COALESCE(SUM(spend),0) as spend, COALESCE(SUM(impressions),0) as impressions,
              COALESCE(SUM(clicks),0) as clicks, COALESCE(SUM(conversions),0) as conversions,
              COALESCE(SUM(reported_revenue),0) as reported_revenue, COUNT(*) as rows
       FROM campaign_metrics WHERE campaign_id = ? AND granularity = 'aggregate'`
    )
    .get(campaignId);
  if (agg && agg.rows > 0) {
    return {
      spend: Number(agg.spend || 0),
      impressions: Number(agg.impressions || 0),
      clicks: Number(agg.clicks || 0),
      reportedConversions: Number(agg.conversions || 0),
      reportedRevenue: Number(agg.reported_revenue || 0),
      metricSource: 'aggregate_metrics',
    };
  }
  const c = db.prepare('SELECT spend FROM campaigns WHERE id = ?').get(campaignId);
  const linkSpend = db.prepare('SELECT COALESCE(SUM(investment),0) as inv FROM tracking_links WHERE campaign_id = ?').get(campaignId);
  const spend = Number(c?.spend || 0) > 0 ? Number(c.spend) : Number(linkSpend?.inv || 0);
  return {
    spend,
    impressions: 0,
    clicks: 0,
    reportedConversions: 0,
    reportedRevenue: 0,
    metricSource: 'manual',
  };
}

export function buildCampaignFinancialMetrics(opcoes = {}) {
  return naRequisicao(`metricas-campanha:${JSON.stringify(opcoes)}`, () => buildCampaignFinancialMetricsAgora(opcoes));
}

function buildCampaignFinancialMetricsAgora({ model = 'last_non_direct', windowDays = 30, provider = null, status = null, campaignId = null } = {}) {
  const campaigns = db.prepare('SELECT * FROM campaigns ORDER BY updated_at DESC').all().map((r) => ({ ...r }));
  const filtered = campaigns.filter((c) => {
    if (campaignId && c.id !== campaignId) return false;
    if (provider && provider !== 'all' && c.provider !== provider) return false;
    if (status && status !== 'all' && c.status !== status) return false;
    return true;
  });

  const attr = computeAttribution({ model, windowDays });
  const attrMap = new Map(attr.byCampaign.filter((x) => x.campaignId).map((x) => [x.campaignId, x]));
  // Daqui o contato só dá a etapa, e a proposta só o cliente: sem ler as 60 colunas de todos.
  const contactById = new Map(db.prepare('SELECT id, stage FROM contacts').all().map((c) => [c.id, c]));
  const propostasPorCliente = new Map();
  for (const p of db.prepare('SELECT id, contact_id FROM proposals').all()) propostasPorCliente.set(p.contact_id, (propostasPorCliente.get(p.contact_id) || 0) + 1);

  return filtered.map((c) => {
    const pm = getCampaignSpendAndPlatformMetrics(c.id);
    const links = db.prepare('SELECT * FROM tracking_links WHERE campaign_id = ?').all(c.id).map((r) => ({ ...r }));
    const zfClicks = db.prepare('SELECT COUNT(*) as n FROM tracking_clicks WHERE campaign_id = ?').get(c.id)?.n || 0;
    const webVisits = db.prepare("SELECT COUNT(*) as n FROM tracking_events WHERE campaign_id = ? AND is_test = 0 AND event_name IN ('page_view','landing_page_view','session_started')").get(c.id)?.n || 0;
    const tpRows = db.prepare('SELECT DISTINCT contact_id FROM contact_touchpoints WHERE campaign_id = ?').all(c.id);
    const leadIds = tpRows.map((r) => r.contact_id).filter((id) => contactById.has(id));
    const leads = leadIds.length;
    const qualifiedLeads = leadIds.filter((id) => {
      const st = contactById.get(id)?.stage;
      return ['qualificacao', 'proposta', 'reuniao', 'fechado'].includes(st);
    }).length;
    const opportunities = leadIds.filter((id) => {
      const st = contactById.get(id)?.stage;
      return ['proposta', 'reuniao', 'fechado'].includes(st);
    }).length;
    const campProposals = { length: [...new Set(leadIds)].reduce((n, id) => n + (propostasPorCliente.get(id) || 0), 0) };
    const att = attrMap.get(c.id) || {
      attributedOrders: 0,
      attributedRevenue: 0,
      receivedRevenue: 0,
      netRevenue: 0,
      refundedAmount: 0,
      firstPurchases: 0,
      repeatPurchases: 0,
      assistedSales: 0,
    };

    const totalClicks = pm.clicks > 0 ? pm.clicks : zfClicks;
    const spend = pm.spend;
    const cpm = pm.impressions > 0 && spend > 0 ? Number(((spend / pm.impressions) * 1000).toFixed(2)) : null;
    const cpc = totalClicks > 0 && spend > 0 ? Number((spend / totalClicks).toFixed(2)) : null;
    const ctr = pm.impressions > 0 && totalClicks > 0 ? Number(((totalClicks / pm.impressions) * 100).toFixed(2)) : null;
    const cpl = leads > 0 && spend > 0 ? Number((spend / leads).toFixed(2)) : null;
    const costPerQualified = qualifiedLeads > 0 && spend > 0 ? Number((spend / qualifiedLeads).toFixed(2)) : null;
    const costPerOpp = opportunities > 0 && spend > 0 ? Number((spend / opportunities).toFixed(2)) : null;
    const cac = att.firstPurchases > 0 && spend > 0 ? Number((spend / att.firstPurchases).toFixed(2)) : null;
    const costPerSale = att.attributedOrders > 0 && spend > 0 ? Number((spend / att.attributedOrders).toFixed(2)) : null;
    const conversionRate = leads > 0 ? Number(((att.attributedOrders / leads) * 100).toFixed(2)) : null;
    const avgTicket = att.attributedOrders > 0 ? Number((att.netRevenue / att.attributedOrders).toFixed(2)) : null;
    const roas = c.currency !== 'BRL' ? null : spend > 0 && att.netRevenue > 0 ? Number((att.netRevenue / spend).toFixed(2)) : spend > 0 ? 0 : null;

    return {
      ...c,
      linksCount: links.length,
      links,
      platformMetrics: {
        impressions: pm.impressions,
        clicks: pm.clicks,
        reportedConversions: pm.reportedConversions,
        reportedRevenue: pm.reportedRevenue,
        source: pm.metricSource,
      },
      observedMetrics: {
        zapflowClicks: zfClicks,
        webVisits,
        leads,
        qualifiedLeads,
        opportunities,
        proposals: campProposals.length,
        sales: att.attributedOrders,
        firstPurchases: att.firstPurchases,
        repeatPurchases: att.repeatPurchases,
        assistedSales: att.assistedSales,
        attributedRevenue: att.attributedRevenue,
        receivedRevenue: att.receivedRevenue,
        netRevenue: att.netRevenue,
        refundedAmount: att.refundedAmount,
      },
      financial: {
        budget: Number(c.budget || 0),
        spend,
        cpm,
        cpc,
        ctr,
        cpl,
        costPerQualified,
        costPerOpp,
        cac,
        costPerSale,
        conversionRate,
        avgTicket,
        roas,
        note: 'ROAS representa receita líquida atribuída dividida pelo investimento, não lucro líquido.',
      },
      contactIds: leadIds,
    };
  });
}

export function buildInvestigableFunnel({ campaignId = null, model = 'last_non_direct', windowDays = 30 } = {}) {
  const camps = buildCampaignFinancialMetrics({ model, windowDays, campaignId });
  const totalSpend = new Set(camps.map(c=>c.currency)).size > 1 ? null : camps.reduce((s, c) => s + c.financial.spend, 0);
  const impressions = camps.reduce((s, c) => s + c.platformMetrics.impressions, 0);
  const platformClicks = camps.reduce((s, c) => s + c.platformMetrics.clicks, 0);
  const zfClicks = camps.reduce((s, c) => s + c.observedMetrics.zapflowClicks, 0);
  const visits = camps.reduce((s, c) => s + c.observedMetrics.webVisits, 0);

  const leadIdSet = new Set();
  for (const c of camps) for (const id of c.contactIds) leadIdSet.add(id);
  const leadIds = [...leadIdSet];
  // Só as colunas que o funil usa, e das mensagens só "a equipe já respondeu?" (antes lia as 200 mil).
  const allContacts = db.prepare('SELECT id, name, phone, stage, origin_source, origin_ref FROM contacts').all();
  const contactById = new Map(allContacts.map((c) => [c.id, c]));
  const contacts = allContacts.filter((c) => (campaignId ? leadIdSet.has(c.id) : true));
  const atendidos = new Set(db.prepare("SELECT DISTINCT contact_id FROM messages WHERE COALESCE(sender, '') != 'client'").all().map((r) => r.contact_id));
  const ordersAll = db.prepare('SELECT * FROM orders').all();
  const ordersByContact = new Map();
  for (const o of ordersAll) {
    if (!o.contact_id) continue;
    if (!ordersByContact.has(o.contact_id)) ordersByContact.set(o.contact_id, []);
    ordersByContact.get(o.contact_id).push(o);
  }
  const serializeContacts = (ids) =>
    ids
      .map((id) => contactById.get(id))
      .filter(Boolean)
      .map((c) => {
        const ords = ordersByContact.get(c.id) || [];
        const netRev = ords.reduce((s, o) => s + getOrderNetRevenue(o), 0);
        return {
          id: c.id,
          name: c.name,
          phone: c.phone,
          stage: c.stage,
          originSource: c.origin_source || '',
          netRevenue: Number(netRev.toFixed(2)),
        };
      });

  const attendedIds = leadIds.filter((id) => atendidos.has(id));
  const qualifiedIds = leadIds.filter((id) => {
    const c = contactById.get(id);
    return c && ['qualificacao', 'proposta', 'reuniao', 'fechado'].includes(c.stage);
  });
  const proposalIds = leadIds.filter((id) => {
    const c = contactById.get(id);
    return c && ['proposta', 'reuniao', 'fechado'].includes(c.stage);
  });
  const salesCount = camps.reduce((s, c) => s + c.observedMetrics.sales, 0);
  const receivedRevenue = camps.reduce((s, c) => s + c.observedMetrics.receivedRevenue, 0);
  const repeatPurchases = camps.reduce((s, c) => s + c.observedMetrics.repeatPurchases, 0);

  // Camada real de toda a base do CRM (para investigação mesmo antes de conectar mídia paga)
  const baseIds = contacts.map((c) => c.id);
  const baseWithOriginIds = contacts.filter((c) => Boolean(c.origin_source || c.origin_ref)).map((c) => c.id);
  const baseAttendedIds = baseIds.filter((id) => atendidos.has(id));
  const baseQualifiedIds = contacts.filter((c) => ['qualificacao', 'proposta', 'reuniao', 'fechado'].includes(c.stage)).map((c) => c.id);
  const baseProposalIds = contacts.filter((c) => ['proposta', 'reuniao', 'fechado'].includes(c.stage)).map((c) => c.id);
  const baseBuyerIds = baseIds.filter((id) => (ordersByContact.get(id) || []).length > 0);
  const baseOrders = ordersAll.filter((o) => !campaignId || (o.contact_id && leadIdSet.has(o.contact_id)));
  const baseNetRevenue = Number(baseOrders.reduce((s, o) => s + getOrderNetRevenue(o), 0).toFixed(2));
  const baseReceivedRevenue = Number(baseOrders.filter(isOrderPaid).reduce((s, o) => s + getOrderNetRevenue(o), 0).toFixed(2));
  const baseRepeatIds = baseIds.filter((id) => (ordersByContact.get(id) || []).length > 1);

  return {
    scope: campaignId ? 'campaign' : 'all_campaigns',
    campaignId,
    totalSpend,
    platformLayer: [
      { id: 'impressions', label: 'Impressões (Plataforma)', count: impressions, source: 'platform_aggregate', clickable: false },
      { id: 'platform_clicks', label: 'Cliques (Plataforma)', count: platformClicks, source: 'platform_aggregate', rateFromPrev: impressions > 0 ? Number(((platformClicks / impressions) * 100).toFixed(2)) : null, clickable: false },
    ],
    observedLayer: [
      { id: 'zf_clicks', label: 'Cliques Rastreados', count: zfClicks, source: 'zapflow_observed', clickable: false },
      { id: 'visits', label: 'Visitas SDK', count: visits, source: 'zapflow_observed', clickable: false },
      { id: 'leads', label: 'Leads Atribuídos', count: leadIds.length, costAccumulated: leadIds.length > 0 && totalSpend > 0 ? Number((totalSpend / leadIds.length).toFixed(2)) : null, contactIds: leadIds.slice(0, 50), contacts: serializeContacts(leadIds.slice(0, 50)), source: 'crm_observed', clickable: leadIds.length > 0 },
      { id: 'attended', label: 'Com Atendimento', count: attendedIds.length, rateFromPrev: leadIds.length > 0 ? Number(((attendedIds.length / leadIds.length) * 100).toFixed(1)) : null, contactIds: attendedIds.slice(0, 50), contacts: serializeContacts(attendedIds.slice(0, 50)), source: 'crm_observed', clickable: attendedIds.length > 0 },
      { id: 'qualified', label: 'Qualificados', count: qualifiedIds.length, rateFromPrev: attendedIds.length > 0 ? Number(((qualifiedIds.length / attendedIds.length) * 100).toFixed(1)) : null, contactIds: qualifiedIds.slice(0, 50), contacts: serializeContacts(qualifiedIds.slice(0, 50)), source: 'crm_observed', clickable: qualifiedIds.length > 0 },
      { id: 'proposal', label: 'Proposta / Reunião', count: proposalIds.length, rateFromPrev: qualifiedIds.length > 0 ? Number(((proposalIds.length / qualifiedIds.length) * 100).toFixed(1)) : null, contactIds: proposalIds.slice(0, 50), contacts: serializeContacts(proposalIds.slice(0, 50)), source: 'crm_observed', clickable: proposalIds.length > 0 },
      { id: 'sales', label: 'Vendas Atribuídas', count: Number(salesCount.toFixed(2)), rateFromPrev: leadIds.length > 0 ? Number(((salesCount / leadIds.length) * 100).toFixed(1)) : null, source: 'crm_observed', clickable: false },
      { id: 'paid', label: 'Receita Recebida', count: receivedRevenue, isCurrency: true, source: 'financial_observed', clickable: false },
      { id: 'repeat', label: 'Recompras', count: Number(repeatPurchases.toFixed(2)), source: 'crm_observed', clickable: false },
    ],
    baseLayer: [
      { id: 'base_total', label: 'Contatos na Base', count: baseIds.length, contactIds: baseIds.slice(0, 50), contacts: serializeContacts(baseIds.slice(0, 50)), source: 'crm_base', clickable: baseIds.length > 0 },
      { id: 'base_origin', label: 'Com Origem', count: baseWithOriginIds.length, rateFromPrev: baseIds.length > 0 ? Number(((baseWithOriginIds.length / baseIds.length) * 100).toFixed(1)) : null, contactIds: baseWithOriginIds.slice(0, 50), contacts: serializeContacts(baseWithOriginIds.slice(0, 50)), source: 'crm_base', clickable: baseWithOriginIds.length > 0 },
      { id: 'base_attended', label: 'Com Atendimento', count: baseAttendedIds.length, rateFromPrev: baseIds.length > 0 ? Number(((baseAttendedIds.length / baseIds.length) * 100).toFixed(1)) : null, contactIds: baseAttendedIds.slice(0, 50), contacts: serializeContacts(baseAttendedIds.slice(0, 50)), source: 'crm_base', clickable: baseAttendedIds.length > 0 },
      { id: 'base_qualified', label: 'Qualificados', count: baseQualifiedIds.length, rateFromPrev: baseIds.length > 0 ? Number(((baseQualifiedIds.length / baseIds.length) * 100).toFixed(1)) : null, contactIds: baseQualifiedIds.slice(0, 50), contacts: serializeContacts(baseQualifiedIds.slice(0, 50)), source: 'crm_base', clickable: baseQualifiedIds.length > 0 },
      { id: 'base_proposal', label: 'Proposta / Reunião', count: baseProposalIds.length, rateFromPrev: baseQualifiedIds.length > 0 ? Number(((baseProposalIds.length / baseQualifiedIds.length) * 100).toFixed(1)) : null, contactIds: baseProposalIds.slice(0, 50), contacts: serializeContacts(baseProposalIds.slice(0, 50)), source: 'crm_base', clickable: baseProposalIds.length > 0 },
      { id: 'base_orders', label: 'Com Pedido', count: baseBuyerIds.length, rateFromPrev: baseIds.length > 0 ? Number(((baseBuyerIds.length / baseIds.length) * 100).toFixed(1)) : null, contactIds: baseBuyerIds.slice(0, 50), contacts: serializeContacts(baseBuyerIds.slice(0, 50)), source: 'crm_base', clickable: baseBuyerIds.length > 0 },
      { id: 'base_revenue', label: 'Receita CRM', count: baseNetRevenue, isCurrency: true, source: 'financial_observed', clickable: false },
      { id: 'base_received', label: 'Recebida', count: baseReceivedRevenue, isCurrency: true, source: 'financial_observed', clickable: false },
      { id: 'base_repeat', label: 'Recompras', count: baseRepeatIds.length, contactIds: baseRepeatIds.slice(0, 50), contacts: serializeContacts(baseRepeatIds.slice(0, 50)), source: 'crm_base', clickable: baseRepeatIds.length > 0 },
    ],
  };
}

export function detectRevenueLeakage(opcoes = {}) {
  return naRequisicao(`vazamentos:${JSON.stringify(opcoes)}`, () => detectRevenueLeakageAgora(opcoes));
}

// Lê só os clientes que estão em alguma campanha (antes lia todos os clientes, todas as
// propostas e TODAS as mensagens da unidade a cada chamada).
function detectRevenueLeakageAgora({ campaignId = null, responseSlaMinutes = 30 } = {}) {
  const camps = buildCampaignFinancialMetrics({ campaignId });
  const ids = [...new Set(camps.flatMap((c) => c.contactIds || []))];
  const contactById = new Map();
  const msgsByContact = new Map();
  const propsByContact = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const lote = ids.slice(i, i + 500);
    const ph = lote.map(() => '?').join(',');
    for (const c of db.prepare(`SELECT id, name, stage, deal_value FROM contacts WHERE id IN (${ph})`).all(...lote)) contactById.set(c.id, c);
    for (const m of db.prepare(`SELECT contact_id, sender, agent_name, created_at FROM messages WHERE contact_id IN (${ph}) ORDER BY created_at ASC`).all(...lote)) {
      if (!msgsByContact.has(m.contact_id)) msgsByContact.set(m.contact_id, []);
      msgsByContact.get(m.contact_id).push(m);
    }
    for (const p of db.prepare(`SELECT * FROM proposals WHERE contact_id IN (${ph})`).all(...lote)) {
      if (!propsByContact.has(p.contact_id)) propsByContact.set(p.contact_id, []);
      propsByContact.get(p.contact_id).push(p);
    }
  }

  const leakages = [];
  for (const camp of camps) {
    const campContacts = camp.contactIds.map((id) => contactById.get(id)).filter(Boolean);
    const noResponse = [];
    const slowResponse = [];
    const stalledProposals = [];
    const agentWastes = new Map();

    for (const ct of campContacts) {
      const ms = msgsByContact.get(ct.id) || [];
      const firstClient = ms.find((m) => m.sender === 'client');
      const firstAgent = ms.find((m) => m.sender !== 'client');
      const lastMsg = ms[ms.length - 1];
      const involvedAgent = firstAgent?.agent_name || lastMsg?.agent_name || 'Sem agente';

      if (!firstAgent && ct.stage !== 'fechado') {
        noResponse.push({ id: ct.id, name: ct.name, stage: ct.stage, dealValue: Number(ct.deal_value || 0) });
        agentWastes.set(involvedAgent, (agentWastes.get(involvedAgent) || 0) + 1);
      } else if (firstClient && firstAgent) {
        const diffMin = (new Date(firstAgent.created_at).getTime() - new Date(firstClient.created_at).getTime()) / 60000;
        if (diffMin > responseSlaMinutes && ct.stage !== 'fechado') {
          slowResponse.push({ id: ct.id, name: ct.name, responseMinutes: Math.round(diffMin), agent: involvedAgent });
        }
      }

      const ctProps = (propsByContact.get(ct.id) || []).filter((p) => p.status === 'sent');
      if (ctProps.length > 0 && ct.stage !== 'fechado') {
        stalledProposals.push({
          id: ct.id,
          name: ct.name,
          proposalTitle: ctProps[0].title,
          amount: Number(ctProps[0].amount || 0),
        });
      }
    }

    if (noResponse.length > 0) {
      const valueAtRisk = noResponse.reduce((s, x) => s + x.dealValue, 0);
      leakages.push({
        id: `leak_noresp_${camp.id}`,
        type: 'paid_leads_without_response',
        severity: 'high',
        title: `${noResponse.length} lead(s) sem atendimento em "${camp.name}"`,
        campaignId: camp.id,
        campaignName: camp.name,
        knownSpend: camp.financial.spend,
        valueAtRisk: valueAtRisk > 0 ? valueAtRisk : null,
        stage: 'atendimento',
        agents: [...agentWastes.keys()],
        contacts: noResponse,
        evidence: `${noResponse.length} contato(s) atribuído(s) à campanha não possuem resposta da equipe/agente no histórico.`,
        possibleCauses: ['Lead chegou fora do horário sem resposta automática', 'Fila de atendimento acumulada'],
        recommendation: 'Priorizar contato imediato no WhatsApp e revisar resposta inicial do agente.',
      });
    }

    if (slowResponse.length > 0) {
      leakages.push({
        id: `leak_slow_${camp.id}`,
        type: 'slow_first_response',
        severity: 'medium',
        title: `Tempo de resposta alto (${slowResponse.length} lead(s)) em "${camp.name}"`,
        campaignId: camp.id,
        campaignName: camp.name,
        knownSpend: camp.financial.spend,
        valueAtRisk: null,
        stage: 'atendimento',
        agents: [...new Set(slowResponse.map((x) => x.agent))],
        contacts: slowResponse,
        evidence: `Tempo de primeira resposta acima de ${responseSlaMinutes} min.`,
        possibleCauses: ['Gargalo no atendimento humano ou IA desativada'],
        recommendation: 'Ativar triagem imediata para leads vindos de tráfego pago.',
      });
    }

    if (stalledProposals.length > 0) {
      const valueAtRisk = stalledProposals.reduce((s, x) => s + x.amount, 0);
      leakages.push({
        id: `leak_prop_${camp.id}`,
        type: 'proposals_without_followup',
        severity: 'high',
        title: `${stalledProposals.length} proposta(s) sem fechamento em "${camp.name}"`,
        campaignId: camp.id,
        campaignName: camp.name,
        knownSpend: camp.financial.spend,
        valueAtRisk: valueAtRisk > 0 ? valueAtRisk : null,
        stage: 'proposta',
        agents: [],
        contacts: stalledProposals,
        evidence: `Propostas enviadas aguardando acompanhamento comercial.`,
        possibleCauses: ['Ausência de cadência de follow-up após envio da proposta'],
        recommendation: 'Agendar follow-up consultivo abordando objeções de preço ou prazo.',
      });
    }

    if (camp.financial.spend > 0 && camp.observedMetrics.sales === 0) {
      leakages.push({
        id: `leak_spend_${camp.id}`,
        type: 'spend_without_sales',
        severity: 'high',
        title: `Investimento sem vendas atribuídas em "${camp.name}"`,
        campaignId: camp.id,
        campaignName: camp.name,
        knownSpend: camp.financial.spend,
        valueAtRisk: camp.financial.spend,
        stage: camp.observedMetrics.leads > 0 ? 'conversao' : 'aquisicao',
        agents: [],
        contacts: campContacts.slice(0, 8).map((x) => ({ id: x.id, name: x.name, stage: x.stage })),
        evidence: `R$ ${camp.financial.spend.toFixed(2)} investido(s) com ${camp.observedMetrics.leads} lead(s) e 0 vendas atribuídas.`,
        possibleCauses:
          camp.observedMetrics.leads === 0
            ? ['Segmentação/anúncio sem gerar cliques qualificados ou rastreamento ausente']
            : ['Leads desqualificados ou falha na conversão comercial'],
        recommendation:
          camp.observedMetrics.leads === 0
            ? 'Verificar instalação do rastreador e revisar palavras-chave/criativos.'
            : 'Revisar qualificação dos leads e objeções nas conversas.',
      });
    }
  }

  return leakages.sort((a, b) => (a.severity === 'high' ? -1 : 1) - (b.severity === 'high' ? -1 : 1));
}

export function buildCohortAnalysis() {
  const tps = db.prepare('SELECT contact_id, campaign_id, occurred_at AS first_at FROM (SELECT contact_id, campaign_id, occurred_at, ROW_NUMBER() OVER (PARTITION BY contact_id ORDER BY occurred_at) AS n FROM contact_touchpoints) x WHERE n = 1').all();
  const orders = db.prepare('SELECT * FROM orders').all();
  const ordersByContact = new Map();
  for (const o of orders) {
    if (!o.contact_id) continue;
    if (!ordersByContact.has(o.contact_id)) ordersByContact.set(o.contact_id, []);
    ordersByContact.get(o.contact_id).push(o);
  }
  const cohorts = new Map();
  for (const row of tps) {
    const month = String(row.first_at || '').slice(0, 7) || 'sem-data';
    if (!cohorts.has(month)) {
      cohorts.set(month, { cohortMonth: month, leads: 0, buyers: 0, recurringBuyers: 0, orders: 0, netRevenue: 0 });
    }
    const b = cohorts.get(month);
    b.leads++;
    const ords = ordersByContact.get(row.contact_id) || [];
    if (ords.length > 0) {
      b.buyers++;
      if (ords.length >= 2) b.recurringBuyers++;
      b.orders += ords.length;
      b.netRevenue += ords.reduce((s, o) => s + getOrderNetRevenue(o), 0);
    }
  }
  return [...cohorts.values()]
    .map((x) => ({
      ...x,
      netRevenue: Number(x.netRevenue.toFixed(2)),
      conversionPct: x.leads > 0 ? Number(((x.buyers / x.leads) * 100).toFixed(1)) : 0,
      repeatPct: x.buyers > 0 ? Number(((x.recurringBuyers / x.buyers) * 100).toFixed(1)) : 0,
      observedLtv: x.buyers > 0 ? Number((x.netRevenue / x.buyers).toFixed(2)) : 0,
    }))
    .sort((a, b) => b.cohortMonth.localeCompare(a.cohortMonth));
}

export function buildConversionDiscrepancies({ model = 'last_non_direct', windowDays = 30 } = {}) {
  const camps = buildCampaignFinancialMetrics({ model, windowDays });
  return camps
    .filter((c) => c.platformMetrics.reportedConversions > 0 || c.observedMetrics.sales > 0 || c.observedMetrics.leads > 0)
    .map((c) => {
      const platformConv = c.platformMetrics.reportedConversions;
      const crmLeads = c.observedMetrics.leads;
      const crmSales = c.observedMetrics.sales;
      const diffVsSales = Number((platformConv - crmSales).toFixed(2));
      const diffVsLeads = Number((platformConv - crmLeads).toFixed(2));
      const notes = [];
      if (platformConv > crmSales && platformConv >= crmLeads) {
        notes.push('A plataforma pode estar contando cliques no botão/leads como conversão, enquanto o CRM mede vendas efetivas.');
      }
      if (crmSales > platformConv && platformConv === 0) {
        notes.push('Sem conversões reportadas/importadas da plataforma para esta campanha; retorno de conversões offline pode melhorar o sinal.');
      }
      if (Math.abs(diffVsSales) > 0) {
        notes.push('Diferenças de janela de atribuição, fuso horário ou atraso de sincronização também explicam variações.');
      }
      return {
        campaignId: c.id,
        campaignName: c.name,
        provider: c.provider,
        platformReportedConversions: platformConv,
        platformReportedRevenue: c.platformMetrics.reportedRevenue,
        crmObservedLeads: crmLeads,
        crmAttributedSales: crmSales,
        crmNetRevenue: c.observedMetrics.netRevenue,
        diffPlatformMinusCrmSales: diffVsSales,
        diffPlatformMinusCrmLeads: diffVsLeads,
        explanations: notes,
      };
    });
}

export function simulateBudgetReallocation({ totalBudget = null, model = 'last_non_direct', windowDays = 30 } = {}) {
  const camps = buildCampaignFinancialMetrics({ model, windowDays }).filter((c) => c.is_paid && c.currency==='BRL');
  const currentTotal = camps.reduce((s, c) => s + c.financial.spend, 0);
  const targetBudget = totalBudget !== null && Number(totalBudget) > 0 ? Number(totalBudget) : currentTotal;
  if (!camps.length || targetBudget <= 0) {
    return {
      ok: true,
      currentTotalSpend: currentTotal,
      simulatedBudget: targetBudget,
      allocations: [],
      disclaimer: 'Sem campanhas pagas com investimento histórico suficiente para simulação.',
    };
  }
  // Pontuação baseada em ROAS histórico observado (limitada para não concentrar 100% em uma só campanha)
  const scored = camps.map((c) => {
    const roas = c.financial.roas ?? 0;
    const sampleFactor = Math.min(1, (c.observedMetrics.leads + c.observedMetrics.sales) / 5);
    const score = Math.max(0.15, (roas > 0 ? Math.min(roas, 8) : 0.25) * (0.4 + 0.6 * sampleFactor));
    return { c, score };
  });
  const totalScore = scored.reduce((s, x) => s + x.score, 0) || 1;
  const allocations = scored.map(({ c, score }) => {
    const share = score / totalScore;
    const suggestedSpend = Number((targetBudget * share).toFixed(2));
    const delta = Number((suggestedSpend - c.financial.spend).toFixed(2));
    const histRoas = c.financial.roas ?? 0;
    // Intervalo conservador (-25% a +10% de eficiência marginal decrescente)
    const estLow = histRoas > 0 ? Number((suggestedSpend * histRoas * 0.75).toFixed(2)) : null;
    const estHigh = histRoas > 0 ? Number((suggestedSpend * histRoas * 1.1).toFixed(2)) : null;
    return {
      campaignId: c.id,
      campaignName: c.name,
      provider: c.provider,
      currentSpend: c.financial.spend,
      suggestedSpend,
      delta,
      historicalRoas: c.financial.roas,
      estimatedRevenueRange: estLow !== null ? { low: estLow, high: estHigh } : null,
      rationale:
        delta > 0
          ? 'Eficiência histórica acima da média da carteira.'
          : delta < 0
            ? 'Baixo retorno observado no período; redistribuir reduz desperdício.'
            : 'Manter alocação atual.',
    };
  });
  return {
    ok: true,
    currentTotalSpend: Number(currentTotal.toFixed(2)),
    simulatedBudget: Number(targetBudget.toFixed(2)),
    allocations,
    disclaimer:
      'Simulação baseada exclusivamente em indicadores históricos observados. Aumentar investimento não gera crescimento linear devido a saturação de audiência e sazonalidade.',
  };
}

// ============================================================================
// 6. JORNADAS DINÂMICAS CORRIGIDAS (SOMENTE EVENTOS REAIS)
// ============================================================================
/**
 * Pastas "Origens da Base": a origem de cada cliente (primeiro toque, senão o último, senão a cadastrada) contada na base
 * inteira, com receita e pedidos, e uma amostra para a lista. Antes saía das 40 jornadas mais recentes,
 * e com base grande a pasta dizia "40 contatos".
 */
export function resumoDasOrigens({ amostra = 12 } = {}) {
  const origem = new Map();
  for (const t of db.prepare("SELECT contact_id, source FROM contact_touchpoints ORDER BY occurred_at ASC").all()) {
    const o = origem.get(t.contact_id);
    if (!o) origem.set(t.contact_id, { primeira: t.source || '', ultima: t.source || '' });
    else o.ultima = t.source || '';
  }
  const pedidos = new Map();
  for (const o of db.prepare('SELECT * FROM orders WHERE contact_id IS NOT NULL').all()) {
    const p = pedidos.get(o.contact_id) || { receita: 0, qtd: 0 };
    p.receita += getOrderNetRevenue(o);
    p.qtd += 1;
    pedidos.set(o.contact_id, p);
  }
  const pastas = new Map();
  for (const c of db.prepare('SELECT id, name, phone, stage, origin_source FROM contacts ORDER BY COALESCE(last_message_at, created_at) DESC').all()) {
    const o = origem.get(c.id);
    // Sem toque rastreado, vale a origem cadastrada no cliente (a mesma do funil "Com origem").
    const raw = String(o?.primeira || o?.ultima || c.origin_source || '');
    const key = raw ? raw.toLowerCase() : '__direct__';
    const p = pedidos.get(c.id);
    const pasta = pastas.get(key) || { key, source: raw, total: 0, revenue: 0, sales: 0, items: [] };
    pasta.total += 1;
    pasta.revenue += p?.receita || 0;
    pasta.sales += p?.qtd || 0;
    if (pasta.items.length < amostra) pasta.items.push({ contactId: c.id, name: c.name, phone: c.phone, stage: c.stage, netRevenue: Number((p?.receita || 0).toFixed(2)) });
    pastas.set(key, pasta);
  }
  return [...pastas.values()].map((p) => ({ ...p, revenue: Number(p.revenue.toFixed(2)) })).sort((a, b) => b.total - a.total);
}

export function buildDynamicJourneys({ limit = 40, campaignId = null } = {}) {
  // Duas etapas: primeiro acha quais jornadas entram (as de atividade mais recente), depois monta só
  // essas. Antes montava a jornada da base inteira, com todas as mensagens na memória, para mostrar 40.
  const contacts = db.prepare('SELECT id, created_at FROM contacts ORDER BY created_at DESC').all();
  const tpsAll = db.prepare('SELECT * FROM contact_touchpoints ORDER BY occurred_at ASC').all();
  const eventsAll = db.prepare('SELECT * FROM tracking_events WHERE is_test = 0 AND contact_id IS NOT NULL ORDER BY created_at ASC').all();
  const ordersAll = db.prepare('SELECT * FROM orders ORDER BY created_at ASC').all();
  const proposalsAll = db.prepare('SELECT * FROM proposals ORDER BY created_at ASC').all();
  const meetingsAll = db.prepare('SELECT * FROM meetings ORDER BY scheduled_at ASC').all();
  // Da conversa a jornada só usa a primeira mensagem do cliente e a primeira da equipe.
  const primeiras = new Map(
    db
      .prepare(
        `SELECT contact_id, MIN(CASE WHEN sender = 'client' THEN created_at END) AS cliente,
                MIN(CASE WHEN COALESCE(sender, '') != 'client' THEN created_at END) AS equipe
         FROM messages GROUP BY contact_id`
      )
      .all()
      .map((r) => [r.contact_id, r])
  );

  const group = (arr, keyFn) => {
    const m = new Map();
    for (const item of arr) {
      const k = keyFn(item);
      if (!k) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(item);
    }
    return m;
  };
  const tpByC = group(tpsAll, (x) => x.contact_id);
  const evByC = group(eventsAll, (x) => x.contact_id);
  const ordByC = group(ordersAll, (x) => x.contact_id);
  const propByC = group(proposalsAll, (x) => x.contact_id);
  const mtgByC = group(meetingsAll, (x) => x.contact_id);

  // A última atividade é o passo mais tarde da jornada (a mesma conta de quando os passos são montados).
  const maisTarde = (a, b) => (!b ? a : !a || String(b).localeCompare(String(a)) > 0 ? b : a);
  const candidatos = [];
  for (const c of contacts) {
    const tps = tpByC.get(c.id) || [];
    if (campaignId && !tps.some((t) => t.campaign_id === campaignId)) continue;
    const evs = evByC.get(c.id) || [];
    let ultima = null;
    for (const tp of tps) ultima = maisTarde(ultima, tp.occurred_at);
    for (const ev of evs.slice(0, 10)) ultima = maisTarde(ultima, ev.created_at);
    if (!tps.length && !evs.length) ultima = maisTarde(ultima, c.created_at);
    const pm = primeiras.get(c.id);
    if (pm) ultima = maisTarde(maisTarde(ultima, pm.cliente), pm.equipe);
    for (const m of mtgByC.get(c.id) || []) ultima = maisTarde(ultima, m.scheduled_at);
    for (const p of propByC.get(c.id) || []) ultima = maisTarde(ultima, p.created_at);
    for (const o of ordByC.get(c.id) || []) {
      ultima = maisTarde(ultima, o.created_at);
      if (isOrderPaid(o) && o.paid_at) ultima = maisTarde(ultima, o.paid_at);
      if (Number(o.refunded_amount || 0) > 0) ultima = maisTarde(ultima, o.refunded_at || o.created_at);
    }
    candidatos.push({ id: c.id, lastActivityAt: ultima || c.created_at });
  }
  const escolhidos = candidatos.sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt))).slice(0, limit);

  const lerContato = db.prepare('SELECT * FROM contacts WHERE id = ?');
  const primeiraDoCliente = db.prepare("SELECT contact_id, sender, agent_name, body, created_at FROM messages WHERE contact_id = ? AND sender = 'client' ORDER BY created_at ASC LIMIT 1");
  const primeiraDaEquipe = db.prepare("SELECT contact_id, sender, agent_name, body, created_at FROM messages WHERE contact_id = ? AND COALESCE(sender, '') != 'client' ORDER BY created_at ASC LIMIT 1");

  const journeys = [];
  for (const { id } of escolhidos) {
    const c = lerContato.get(id);
    if (!c) continue;
    const tps = tpByC.get(c.id) || [];
    const evs = evByC.get(c.id) || [];
    const ords = ordByC.get(c.id) || [];
    const props = propByC.get(c.id) || [];
    const mtgs = mtgByC.get(c.id) || [];
    const msgs = [primeiraDoCliente.get(c.id), primeiraDaEquipe.get(c.id)].filter(Boolean);

    const steps = [];
    // 1. Touchpoints reais (somente se existirem!)
    for (const tp of tps) {
      const label = tp.click_token || tp.gclid || tp.fbclid
        ? `Clique rastreado (${tp.source || tp.channel})`
        : tp.provenance === 'manual'
          ? `Origem declarada (${tp.source || tp.channel})`
          : `Aquisição (${tp.source || tp.channel})`;
      steps.push({
        type: 'touchpoint',
        at: tp.occurred_at,
        label,
        detail: [tp.campaign, tp.term, tp.attribution_quality].filter(Boolean).join(' · '),
        campaignId: tp.campaign_id,
      });
    }
    // 2. Eventos web/SDK reais
    for (const ev of evs.slice(0, 10)) {
      steps.push({
        type: 'event',
        at: ev.created_at,
        label: `Evento: ${ev.event_name}`,
        detail: ev.page_url || ev.utm_campaign || '',
        campaignId: ev.campaign_id,
      });
    }
    // 3. Cadastro na base (quando não há touchpoint anterior)
    if (!tps.length && !evs.length) {
      steps.push({
        type: 'created',
        at: c.created_at,
        label: 'Contato criado na base',
        detail: c.origin_source ? `Origem: ${c.origin_source}` : 'Criação manual / direta',
      });
    }
    // 4. Primeira mensagem do cliente e primeira resposta de agente
    const firstClient = msgs.find((m) => m.sender === 'client');
    const firstAgent = msgs.find((m) => m.sender !== 'client');
    if (firstClient) {
      steps.push({ type: 'message_in', at: firstClient.created_at, label: 'Conversa iniciada', detail: String(firstClient.body || '').slice(0, 90) });
    }
    if (firstAgent) {
      steps.push({ type: 'message_out', at: firstAgent.created_at, label: `Atendimento (${firstAgent.agent_name || 'Equipe'})`, detail: String(firstAgent.body || '').slice(0, 90) });
    }
    // 5. Reuniões
    for (const m of mtgs) {
      steps.push({ type: 'meeting', at: m.scheduled_at, label: `Reunião: ${m.title}`, detail: m.status || 'agendada' });
    }
    // 6. Propostas / Contratos
    for (const p of props) {
      steps.push({ type: 'proposal', at: p.created_at, label: `${p.doc_type || 'Proposta'}: ${p.title}`, detail: `${p.status} · R$ ${Number(p.amount || 0).toFixed(2)}` });
    }
    // 7. Pedidos, Pagamentos Confirmados e Estornos (distinção rigorosa!)
    for (const o of ords) {
      steps.push({
        type: 'order',
        at: o.created_at,
        label: `Pedido criado: ${o.item_name}`,
        detail: `R$ ${Number(o.total_amount || 0).toFixed(2)} · Pagamento: ${isOrderPaid(o) ? 'confirmado' : 'pendente'}`,
      });
      if (isOrderPaid(o) && o.paid_at) {
        steps.push({
          type: 'payment',
          at: o.paid_at,
          label: 'Pagamento confirmado',
          detail: `R$ ${getOrderNetRevenue(o).toFixed(2)}`,
        });
      }
      if (Number(o.refunded_amount || 0) > 0) {
        steps.push({
          type: 'refund',
          at: o.refunded_at || o.created_at,
          label: 'Estorno registrado',
          detail: `-R$ ${Number(o.refunded_amount).toFixed(2)}`,
        });
      }
    }

    steps.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    const netRevenue = ords.reduce((s, o) => s + getOrderNetRevenue(o), 0);
    const receivedRevenue = ords.filter(isOrderPaid).reduce((s, o) => s + getOrderNetRevenue(o), 0);
    const firstTp = tps[0] || null;
    const lastTp = tps[tps.length - 1] || null;

    journeys.push({
      contactId: c.id,
      name: c.name,
      phone: c.phone,
      stage: c.stage,
      touchpointsCount: tps.length,
      firstOrigin: firstTp ? { source: firstTp.source, campaign: firstTp.campaign, channel: firstTp.channel, quality: firstTp.attribution_quality } : null,
      lastOrigin: lastTp ? { source: lastTp.source, campaign: lastTp.campaign, channel: lastTp.channel, quality: lastTp.attribution_quality } : null,
      ordersCount: ords.length,
      paidOrdersCount: ords.filter(isOrderPaid).length,
      netRevenue: Number(netRevenue.toFixed(2)),
      receivedRevenue: Number(receivedRevenue.toFixed(2)),
      steps,
      lastActivityAt: steps[steps.length - 1]?.at || c.created_at,
    });
  }

  return journeys;
}

// ============================================================================
// 7. SAÚDE DO RASTREAMENTO & CONVERSION FEEDBACK LOOP
// ============================================================================
export function getTrackingHealth() {
  const sites = db.prepare('SELECT * FROM tracking_sites ORDER BY created_at DESC').all().map((r) => ({ ...r }));
  const lastEvent = db.prepare('SELECT event_name, created_at, site_id FROM tracking_events WHERE is_test = 0 ORDER BY created_at DESC LIMIT 1').get();
  const totalEvents = db.prepare('SELECT COUNT(*) as n FROM tracking_events WHERE is_test = 0').get()?.n || 0;
  const unidentifiedEvents = db.prepare("SELECT COUNT(*) as n FROM tracking_events WHERE is_test = 0 AND (contact_id IS NULL OR contact_id = '')").get()?.n || 0;
  const totalContacts = db.prepare('SELECT COUNT(*) as n FROM contacts').get()?.n || 0;
  const contactsWithoutOrigin = db.prepare("SELECT COUNT(*) as n FROM contacts WHERE (origin_source = '' OR origin_source IS NULL) AND (origin_ref = '' OR origin_ref IS NULL)").get()?.n || 0;
  const campaignsWithoutLinksOrMetrics = db
    .prepare(
      `SELECT COUNT(*) as n FROM campaigns c
       WHERE NOT EXISTS (SELECT 1 FROM tracking_links l WHERE l.campaign_id = c.id)
         AND NOT EXISTS (SELECT 1 FROM campaign_metrics m WHERE m.campaign_id = c.id)`
    )
    .get()?.n || 0;
  const openReconciliations = db.prepare("SELECT COUNT(*) as n FROM reconciliation_queue WHERE status = 'open'").get()?.n || 0;
  const ordersTotal = db.prepare('SELECT COUNT(*) as n FROM orders').get()?.n || 0;
  const attr = computeAttribution({ model: 'last_non_direct', windowDays: 30 });
  const cfg = getSetting('tracking_config', {});
  const isLocalOnly = !cfg.publicBaseUrl || !/^https:\/\//i.test(cfg.publicBaseUrl) || /127\.0\.0\.1|localhost/i.test(cfg.publicBaseUrl);

  const alerts = [];
  if (isLocalOnly) alerts.push('Endereço público HTTPS ainda não configurado; eventos externos precisam de domínio HTTPS.');
  if (sites.length === 0) alerts.push('Nenhum site cadastrado para o SDK universal.');
  if (contactsWithoutOrigin > 0) alerts.push(`${contactsWithoutOrigin} contato(s) sem origem registrada.`);
  if (attr.totals.unattributedOrders > 0) alerts.push(`${attr.totals.unattributedOrders} venda(s) sem campanha atribuída.`);
  if (openReconciliations > 0) alerts.push(`${openReconciliations} item(ns) aguardando reconciliação manual.`);

  return {
    scriptDetected: totalEvents > 0,
    sitesCount: sites.length,
    sites,
    lastEventAt: lastEvent?.created_at || null,
    lastEventName: lastEvent?.event_name || null,
    totalEvents,
    unidentifiedEvents,
    totalContacts,
    contactsWithoutOrigin,
    originCoveragePct: totalContacts > 0 ? Number((((totalContacts - contactsWithoutOrigin) / totalContacts) * 100).toFixed(1)) : 0,
    campaignsWithoutLinksOrMetrics,
    unattributedOrders: attr.totals.unattributedOrders,
    ordersTotal,
    openReconciliations,
    publicHttpsConfigured: !isLocalOnly,
    alerts,
  };
}

export function enqueueCommercialConversion({
  provider = 'google_ads',
  accountId = null,
  eventName = 'payment_confirmed',
  contactId,
  orderId = null,
  proposalId = null,
  value = 0,
  currency = 'BRL',
  eventTime = new Date().toISOString(),
  consentGranted = false,
}) {
  if (!consentGranted) return { ok: false, skipped: true, reason: 'Consentimento não concedido.' };
  const clickIdType = {google_ads:'gclid',meta_ads:'fbclid',tiktok_ads:'ttclid',microsoft_ads:'msclkid'}[provider];
  if (!clickIdType) return {ok:false, reason:'Provedor sem identificador compatível.'};
  const tp = db.prepare(`SELECT ${clickIdType} AS click_id FROM contact_touchpoints
    WHERE contact_id=? AND ${clickIdType} != '' AND occurred_at <= ? ORDER BY occurred_at DESC LIMIT 1`).get(contactId,eventTime);
  const clickIdValue = tp?.click_id;
  if (!clickIdValue) return {ok:false,reason:'Sem clique elegível para este provedor.'};

  const dedupId = crypto
    .createHash('sha256')
    .update(`${provider}|${eventName}|${contactId}|${orderId || ''}|${proposalId || ''}`)
    .digest('hex')
    .slice(0, 24);

  const existing = db.prepare('SELECT id, status FROM conversion_queue WHERE dedup_id = ?').get(dedupId);
  if (existing) return { ok: true, deduplicated: true, id: existing.id, status: existing.status };

  const id = uid('cnv');
  db.prepare(
    `INSERT INTO conversion_queue (id, provider, account_id, event_name, contact_id, order_id, proposal_id, click_id_type, click_id_value, value, currency, event_time, dedup_id, consent_granted, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?)`
  ).run(id, provider, accountId, eventName, contactId, orderId, proposalId, clickIdType, clickIdValue, Number(value || 0), currency, eventTime, dedupId, new Date().toISOString());

  return { ok: true, id, dedupId, clickIdType, hasClickId: Boolean(clickIdValue) };
}

export function universalSdkSource({ publicBaseUrl, siteKey, consentMode = true, collectPath = '/t/collect' }) {
  return `/*! ZapFlow Universal Tracking SDK v3.0 — Não bloqueante, com consentimento e minimização de dados */
(function(w,d){
  var BASE=${JSON.stringify(publicBaseUrl)};
  var COLLECT=${JSON.stringify(collectPath)};
  var KEY=${JSON.stringify(siteKey)};
  var CONSENT_REQ=${JSON.stringify(Boolean(consentMode))};
  var K_VIS="zf_vid_v3",K_SES="zf_sid_v3",K_UTM="zf_acq_v3";
  function rid(p){return p+"_"+Math.random().toString(36).slice(2,10)+Date.now().toString(36).slice(-4)}
  function getVis(){try{var v=localStorage.getItem(K_VIS);if(!v){v=rid("vis");localStorage.setItem(K_VIS,v)}return v}catch(e){return rid("vis")}}
  function getSes(){try{var s=sessionStorage.getItem(K_SES);if(!s){s=rid("ses");sessionStorage.setItem(K_SES,s)}return s}catch(e){return rid("ses")}}
  var PARAMS=["utm_source","utm_medium","utm_campaign","utm_content","utm_term","gclid","gbraid","wbraid","fbclid","ttclid","msclkid"];
  function captureAcq(){
    var q=new URLSearchParams(w.location.search),acq={},hit=false;
    try{acq=JSON.parse(localStorage.getItem(K_UTM)||"{}")}catch(e){}
    PARAMS.forEach(function(k){var v=q.get(k);if(v){if(!hit)acq={};acq[k]=v.slice(0,200);hit=true}});
    if(hit){acq.landing=w.location.href.split("#")[0];try{localStorage.setItem(K_UTM,JSON.stringify(acq))}catch(e){}}
    return acq;
  }
  var acq={};
  var consentGranted=!CONSENT_REQ||w.__ZAPFLOW_CONSENT__===true;
  function send(eventName,extra){
    if(!consentGranted)return;
    var body=Object.assign({
      site_key:KEY,consent_granted:consentGranted,
      event_id:rid("evt"),
      event_name:eventName,
      visitor_id:getVis(),
      session_id:getSes(),
      page_url:w.location.origin+w.location.pathname,
      referrer:d.referrer.split(/[?#]/)[0]
    },acq,extra||{});
    // Sem sendBeacon: ele sempre manda cookie, e no site do cliente (outra origem) o navegador
    // descarta o envio porque o /t/collect não libera credenciais. O beacon ainda devolvia true,
    // então nada chegava. fetch com keepalive sobrevive à saída da página do mesmo jeito.
    fetch(BASE+COLLECT,{method:"POST",mode:"cors",credentials:"omit",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),keepalive:true}).catch(function(){});
  }
  w.ZapFlowTrack={
    grantConsent:function(){if(consentGranted)return;consentGranted=true;acq=captureAcq();send("session_started");send("page_view")},
    track:function(name,props){send(name,{payload:props||{}})},
    identify:function(info){
      if(!info||typeof info!=="object")return;
      send("lead_identified",{identify:{name:info.name||"",phone:info.phone||"",email:info.email||""}});
    }
  };
  if(consentGranted){acq=captureAcq();send("session_started");send("page_view")}
  d.addEventListener("click",function(ev){
    var a=ev.target&&ev.target.closest?ev.target.closest("a[href*='wa.me'],a[href*='api.whatsapp.com'],[data-zf-cta]"):null;
    if(a)send(a.hasAttribute("data-zf-cta")?"cta_clicked":"whatsapp_clicked",{payload:{label:(a.textContent||"").trim().slice(0,80)}});
  },true);
})(window,document);`;
}

// Executa migração idempotente ao carregar o módulo
aoAbrirUnidade(migrateLegacyTrackingToV3);
