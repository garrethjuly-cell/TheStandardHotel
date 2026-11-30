'use strict';

function normalizeInternationalPhone(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /@(lid|g\\.us|broadcast)$/i.test(raw)) return null;
  const candidate = raw.split('@')[0].split(':')[0];
  const digits = candidate.replace(/\\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
}

function ensureClientIdentitySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL UNIQUE,
      phone_normalized TEXT NOT NULL UNIQUE,
      phone_display TEXT NOT NULL,
      display_name TEXT,
      first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_clients_display_name ON clients(display_name);
  `);
  ensureColumn(db, 'enquiries', 'client_id', 'TEXT');
}

function findOrCreateClient(db, phone, displayName = null, seenAt = null) {
  const normalized = normalizeInternationalPhone(phone);
  if (!normalized) return null;
  const timestamp = typeof seenAt === 'string' && seenAt.trim() ? seenAt : null;
  db.prepare(`
    INSERT OR IGNORE INTO clients(client_id, phone_normalized, phone_display, display_name, first_seen_at, last_seen_at)
    VALUES ('pending', ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), COALESCE(?, CURRENT_TIMESTAMP))
  `).run(normalized, `+${normalized}`, displayName || null, timestamp, timestamp);
  let client = db.prepare('SELECT id, client_id FROM clients WHERE phone_normalized = ?').get(normalized);
  if (!client) {
    // The placeholder is replaced inside the same transaction as the insert.
    const inserted = db.prepare('SELECT id FROM clients WHERE phone_normalized = ?').get(normalized);
    if (!inserted) throw new Error('Unable to create or locate the client record.');
    db.prepare('UPDATE clients SET client_id = ? WHERE id = ?').run(`SHR-${inserted.id}`, inserted.id);
    client = db.prepare('SELECT id, client_id FROM clients WHERE id = ?').get(inserted.id);
  } else if (client.client_id === 'pending') {
    db.prepare('UPDATE clients SET client_id = ? WHERE id = ?').run(`SHR-${client.id}`, client.id);
    client = { ...client, client_id: `SHR-${client.id}` };
  }
  db.prepare(`
    UPDATE clients
    SET display_name = COALESCE(?, display_name),
        last_seen_at = COALESCE(?, CURRENT_TIMESTAMP),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(displayName || null, timestamp, client.id);
  return { id: Number(client.id), clientId: client.client_id, phone: `+${normalized}` };
}

function applyClientIdentityMigration(db) {
  ensureClientIdentitySchema(db);
  const migrate = db.transaction(() => {
    const legacyRows = db.prepare(`
      SELECT id, sender_phone, sender_name, created_at
      FROM enquiries
      WHERE source = 'whatsapp_business' AND sender_phone IS NOT NULL AND TRIM(sender_phone) <> ''
      ORDER BY created_at ASC, id ASC
    `).all();
    const update = db.prepare('UPDATE enquiries SET client_id = ? WHERE id = ? AND (client_id IS NULL OR client_id = "")');
    for (const row of legacyRows) {
      const client = findOrCreateClient(db, row.sender_phone, row.sender_name, row.created_at);
      if (client) update.run(client.clientId, row.id);
    }
  });
  migrate.immediate();
  return { migrated: true, clients: db.prepare('SELECT COUNT(*) AS count FROM clients').get().count };
}

module.exports = { normalizeInternationalPhone, ensureClientIdentitySchema, findOrCreateClient, applyClientIdentityMigration };
