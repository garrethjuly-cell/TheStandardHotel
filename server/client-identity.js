'use strict';

function normalizeInternationalPhone(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || /@(lid|g\.us|broadcast)$/i.test(raw)) return null;
  const candidate = raw.split('@')[0].split(':')[0];
  const digits = candidate.replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function quoteIdentifier(value) {
  return '"' + String(value).replace(/"/g, '""') + '"';
}

function tableInfo(db, table) {
  return db.prepare('PRAGMA table_info(' + quoteIdentifier(table) + ')').all();
}

function ensureColumn(db, table, column, definition) {
  const columns = tableInfo(db, table).map(row => row.name);
  if (!columns.includes(column)) {
    db.exec('ALTER TABLE ' + quoteIdentifier(table) + ' ADD COLUMN ' + quoteIdentifier(column) + ' ' + definition);
  }
}

function ensureClientIdentitySchema(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS clients (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT,' +
    'client_id TEXT NOT NULL UNIQUE,' +
    'phone_normalized TEXT NOT NULL UNIQUE,' +
    'phone_display TEXT NOT NULL,' +
    'display_name TEXT,' +
    'first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
    'last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
    'created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
    'updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)'
  );

  // Legacy installations may already have a clients table with a different
  // layout. Add identity fields in place; never drop or replace the table.
  const clientColumns = {
    id: 'INTEGER',
    client_id: 'TEXT',
    phone_normalized: 'TEXT',
    phone_display: 'TEXT',
    display_name: 'TEXT',
    first_seen_at: 'TEXT',
    last_seen_at: 'TEXT',
    created_at: 'TEXT',
    updated_at: 'TEXT'
  };
  for (const [column, definition] of Object.entries(clientColumns)) {
    ensureColumn(db, 'clients', column, definition);
  }

  const rows = db.prepare('SELECT rowid AS __rowid__, * FROM clients ORDER BY rowid').all();
  const usedClientIds = new Set();
  const usedPhones = new Set();
  let nextClientNumber = rows.reduce((max, row) => {
    const match = String(row.client_id || '').match(/^SHR-(\d+)$/);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  const updateClient = db.prepare(
    'UPDATE clients SET id=?, client_id=?, phone_normalized=?, phone_display=?,' +
    ' display_name=?, first_seen_at=?, last_seen_at=?, created_at=?, updated_at=? WHERE rowid=?'
  );
  const now = new Date().toISOString();
  for (const row of rows) {
    const id = Number(row.id) || Number(row.__rowid__);
    let clientId = typeof row.client_id === 'string' ? row.client_id.trim() : '';
    if (!clientId || usedClientIds.has(clientId)) {
      do { nextClientNumber += 1; clientId = 'SHR-' + nextClientNumber; }
      while (usedClientIds.has(clientId));
    }
    usedClientIds.add(clientId);

    const rawPhone = row.phone_normalized || row.phone_display || row.phone ||
      row.phone_number || row.mobile || row.whatsapp_phone || row.whatsapp_number || '';
    let phoneNormalized = normalizeInternationalPhone(String(rawPhone));
    if (phoneNormalized && usedPhones.has(phoneNormalized)) phoneNormalized = null;
    if (phoneNormalized) usedPhones.add(phoneNormalized);
    const phoneDisplay = String(row.phone_display || (phoneNormalized ? '+' + phoneNormalized : rawPhone || '')).trim();
    const displayName = row.display_name || row.name || row.full_name || row.guest_name || row.customer_name || null;
    const createdAt = row.created_at || row.created_on || now;
    const firstSeenAt = row.first_seen_at || createdAt;
    const lastSeenAt = row.last_seen_at || row.updated_at || createdAt || now;
    const updatedAt = row.updated_at || createdAt || now;
    updateClient.run(id, clientId, phoneNormalized, phoneDisplay, displayName, firstSeenAt, lastSeenAt, createdAt, updatedAt, row.__rowid__);
  }

  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_client_id_unique ON clients(client_id);' +
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_phone_normalized_unique ON clients(phone_normalized);' +
    'CREATE INDEX IF NOT EXISTS idx_clients_display_name ON clients(display_name);'
  );
  ensureColumn(db, 'enquiries', 'client_id', 'TEXT');
  ensureColumn(db, 'enquiries', 'whatsapp_message_timestamp', 'INTEGER');
  ensureColumn(db, 'enquiries', 'whatsapp_message_at', 'TEXT');
  ensureColumn(db, 'enquiries', 'whatsapp_message_at_harare', 'TEXT');
}

function nextClientId(db) {
  const row = db.prepare(
    "SELECT COALESCE(MAX(CAST(SUBSTR(client_id, 5) AS INTEGER)), 0) + 1 AS next_id " +
    "FROM clients WHERE client_id GLOB 'SHR-[0-9]*'"
  ).get();
  return 'SHR-' + Number(row.next_id || 1);
}

function buildLegacyClientInsert(db, normalized, displayName, timestamp) {
  const info = tableInfo(db, 'clients');
  const byName = new Map(info.map(column => [column.name.toLowerCase(), column]));
  const values = {};
  const phoneDisplay = '+' + normalized;
  const safeName = (typeof displayName === 'string' && displayName.trim()) ? displayName.trim() : 'WhatsApp guest';
  const clientId = nextClientId(db);
  const createdAt = timestamp || new Date().toISOString();

  const aliases = {
    client_id: clientId,
    phone_normalized: normalized,
    phone_display: phoneDisplay,
    phone: phoneDisplay,
    phone_number: phoneDisplay,
    mobile: phoneDisplay,
    whatsapp_phone: phoneDisplay,
    whatsapp_number: phoneDisplay,
    phone_e164: phoneDisplay,
    display_name: safeName,
    name: safeName,
    full_name: safeName,
    guest_name: safeName,
    customer_name: safeName,
    first_name: safeName,
    first_seen_at: createdAt,
    last_seen_at: createdAt,
    created_at: createdAt,
    created_on: createdAt,
    updated_at: createdAt
  };

  for (const [name, value] of Object.entries(aliases)) {
    if (byName.has(name)) values[byName.get(name).name] = value;
  }

  // Integer primary keys are generated by SQLite. A legacy non-primary id
  // column, if required, receives a monotonically increasing numeric value.
  const idColumn = byName.get('id');
  if (idColumn && idColumn.notnull && !idColumn.pk && idColumn.dflt_value == null) {
    const current = db.prepare('SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) + 1 AS next_id FROM clients').get();
    values[idColumn.name] = Number(current.next_id || 1);
  }

  const missing = info.filter(column =>
    column.notnull && !column.pk && column.dflt_value == null &&
    !Object.prototype.hasOwnProperty.call(values, column.name)
  ).map(column => column.name);

  if (missing.length) {
    throw new Error(
      'Legacy clients table has required columns that cannot be populated safely: ' +
      missing.join(', ') + '. Add an explicit source mapping before retrying the migration.'
    );
  }

  const columns = Object.keys(values);
  const sql = 'INSERT INTO clients (' + columns.map(quoteIdentifier).join(', ') + ') VALUES (' +
    columns.map(() => '?').join(', ') + ') ON CONFLICT(phone_normalized) DO NOTHING';
  return { sql, params: columns.map(column => values[column]) };
}

function findOrCreateClient(db, phone, displayName = null, seenAt = null) {
  const normalized = normalizeInternationalPhone(phone);
  if (!normalized) return null;
  const timestamp = typeof seenAt === 'string' && seenAt.trim() ? seenAt : null;
  let client = db.prepare('SELECT id, client_id FROM clients WHERE phone_normalized = ?').get(normalized);

  if (!client) {
    const insert = buildLegacyClientInsert(db, normalized, displayName, timestamp);
    db.prepare(insert.sql).run(...insert.params);
    client = db.prepare('SELECT id, client_id FROM clients WHERE phone_normalized = ?').get(normalized);
  }

  if (!client) {
    throw new Error('Client insert completed without a matching normalized phone record.');
  }
  db.prepare(
    'UPDATE clients SET display_name = COALESCE(?, display_name),' +
    ' last_seen_at = COALESCE(?, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = ?'
  ).run(displayName || null, timestamp, client.id);
  return { id: Number(client.id), clientId: client.client_id, phone: '+' + normalized };
}

function applyClientIdentityMigration(db) {
  ensureClientIdentitySchema(db);
  const migrate = db.transaction(() => {
    const legacyRows = db.prepare(
      "SELECT id, sender_phone, sender_name, created_at FROM enquiries " +
      "WHERE source = 'whatsapp_business' AND sender_phone IS NOT NULL AND TRIM(sender_phone) <> '' " +
      "ORDER BY created_at ASC, id ASC"
    ).all();
    const update = db.prepare(
      "UPDATE enquiries SET client_id = ? WHERE id = ? AND (client_id IS NULL OR client_id = '')"
    );
    for (const row of legacyRows) {
      const client = findOrCreateClient(db, row.sender_phone, row.sender_name, row.created_at);
      if (client) update.run(String(client.id), row.id);
    }
  });
  migrate.immediate();
  return { migrated: true, clients: db.prepare('SELECT COUNT(*) AS count FROM clients').get().count };
}

module.exports = {
  normalizeInternationalPhone,
  ensureClientIdentitySchema,
  findOrCreateClient,
  applyClientIdentityMigration
};
