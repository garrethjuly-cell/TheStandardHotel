'use strict';

// This is the complete set of tables and columns required by the current
// application runtime, including reception, reset, payment and WhatsApp data.
// Production startup validates this manifest before running any startup DDL,
// migration, PRAGMA that changes database state, or seed statement.
const REQUIRED_SCHEMA = Object.freeze({
  staff: { columns: { id: 'INTEGER', username: 'TEXT', password_hash: 'TEXT', role: 'TEXT', active: 'INTEGER', created_at: 'TEXT' }, primaryKey: ['id'] },
  rooms: { columns: { id: 'TEXT', name: 'TEXT', price_single: 'REAL', price_double: 'REAL', price: 'REAL', inventory_count: 'INTEGER', content_json: 'TEXT', updated_at: 'TEXT' }, primaryKey: ['id'] },
  addons: { columns: { id: 'TEXT', name: 'TEXT', price: 'REAL', active: 'INTEGER', updated_at: 'TEXT' }, primaryKey: ['id'] },
  bookings: { columns: { id: 'INTEGER', reference: 'TEXT', checkin: 'TEXT', checkout: 'TEXT', guests: 'INTEGER', room_id: 'TEXT', room_name: 'TEXT', amount: 'REAL', booking_status: 'TEXT', payment_status: 'TEXT', selected_addons_json: 'TEXT', created_at: 'TEXT' }, primaryKey: ['id'] },
  booking_holds: { columns: { reference: 'TEXT', room_id: 'TEXT', checkin: 'TEXT', checkout: 'TEXT', status: 'TEXT', expires_at: 'TEXT', created_at: 'TEXT' }, primaryKey: ['reference'] },
  payment_transactions: { columns: { reference: 'TEXT', booking_json: 'TEXT', poll_url: 'TEXT', amount: 'REAL', status: 'TEXT', paynow_status: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' }, primaryKey: ['reference'] },
  reviews: { columns: { id: 'INTEGER', guest_name: 'TEXT', rating: 'INTEGER', explanation: 'TEXT', published: 'INTEGER', updated_at: 'TEXT' }, primaryKey: ['id'] },
  content_items: { columns: { id: 'INTEGER', section: 'TEXT', title: 'TEXT', body: 'TEXT', media_url: 'TEXT', media_type: 'TEXT', published: 'INTEGER', updated_at: 'TEXT' }, primaryKey: ['id'] },
  site_settings: { columns: { key: 'TEXT', value: 'TEXT', updated_at: 'TEXT' }, primaryKey: ['key'] },
  web_sessions: { columns: { sid: 'TEXT', sess: 'TEXT', expire: 'INTEGER' }, primaryKey: ['sid'] },
  enquiries: { columns: { id: 'INTEGER', message: 'TEXT', status: 'TEXT', source: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT', acknowledged_at: 'TEXT', acknowledged_by_staff_id: 'INTEGER', acknowledged_by_username: 'TEXT', sender_name: 'TEXT', sender_phone: 'TEXT', sender_jid: 'TEXT', client_id: 'TEXT', whatsapp_message_timestamp: 'INTEGER', whatsapp_message_at: 'TEXT', whatsapp_message_at_harare: 'TEXT' }, primaryKey: ['id'] },
  clients: { columns: { id: 'INTEGER', client_id: 'TEXT', phone_normalized: 'TEXT', phone_display: 'TEXT', display_name: 'TEXT', first_seen_at: 'TEXT', last_seen_at: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' }, primaryKey: ['id'] },
  enquiry_devices: { columns: { id: 'INTEGER', device_id: 'TEXT', staff_id: 'INTEGER', fcm_token: 'TEXT', active: 'INTEGER', created_at: 'TEXT', updated_at: 'TEXT', last_seen_at: 'TEXT' }, primaryKey: ['id'] },
  enquiry_alarms: { columns: { id: 'INTEGER', enquiry_id: 'INTEGER', device_id: 'TEXT', dismissed_at: 'TEXT', dismissed_by_staff_id: 'INTEGER', created_at: 'TEXT', dismissed_by_username: 'TEXT' }, primaryKey: ['id'] },
  reset_role_permissions: { columns: { role: 'TEXT', category_key: 'TEXT', can_execute: 'INTEGER', updated_by: 'INTEGER', updated_at: 'TEXT' }, primaryKey: ['role', 'category_key'] },
  reset_operations: { columns: { id: 'INTEGER', actor_staff_id: 'INTEGER', actor_username: 'TEXT', categories_json: 'TEXT', counts_json: 'TEXT', backup_file: 'TEXT', created_at: 'TEXT' }, primaryKey: ['id'] },
  whatsapp_gateway_events: { columns: { id: 'INTEGER', event_id: 'TEXT', notification_key: 'TEXT', gateway_device_id: 'TEXT', staff_id: 'INTEGER', enquiry_id: 'INTEGER', package_name: 'TEXT', sender: 'TEXT', message_preview: 'TEXT', posted_at_epoch_ms: 'INTEGER', preview_available: 'INTEGER', created_at: 'TEXT' }, primaryKey: ['id'] },
  whatsapp_handoffs: { columns: { id: 'INTEGER', enquiry_id: 'INTEGER', staff_id: 'INTEGER', recipient: 'TEXT', message: 'TEXT', state: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' }, primaryKey: ['id'] },
  whatsapp_webhook_events: { columns: { event_id: 'TEXT', enquiry_id: 'INTEGER', received_at: 'TEXT' }, primaryKey: ['event_id'] },
  audit_log: { columns: { id: 'INTEGER', actor_staff_id: 'INTEGER', action: 'TEXT', target_type: 'TEXT', target_id: 'TEXT', details_json: 'TEXT', created_at: 'TEXT' }, primaryKey: ['id'] }
});

function sqliteAffinity(declaredType) {
  const type = String(declaredType || '').toUpperCase();
  if (type.includes('INT')) return 'INTEGER';
  if (type.includes('CHAR') || type.includes('CLOB') || type.includes('TEXT')) return 'TEXT';
  if (type.includes('BLOB') || !type) return 'BLOB';
  if (type.includes('REAL') || type.includes('FLOA') || type.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function validateExistingSchema(db) {
  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name)
  );
  const problems = [];

  for (const [table, expected] of Object.entries(REQUIRED_SCHEMA)) {
    if (!existingTables.has(table)) {
      problems.push(`missing table ${table}`);
      continue;
    }

    const actualColumns = db.prepare(`PRAGMA table_info("${table}")`).all();
    const byName = new Map(actualColumns.map(column => [column.name, column]));
    for (const [columnName, expectedType] of Object.entries(expected.columns)) {
      const actual = byName.get(columnName);
      if (!actual) {
        problems.push(`missing column ${table}.${columnName}`);
      } else if (
        sqliteAffinity(actual.type) !== sqliteAffinity(expectedType) &&
        !(table === 'enquiries' && columnName === 'client_id' &&
          sqliteAffinity(actual.type) === 'INTEGER' && sqliteAffinity(expectedType) === 'TEXT')
      ) {
        problems.push(`incompatible type for ${table}.${columnName}: expected ${expectedType}, found ${actual.type || '(none)'}`);
      }
    }

    const actualPrimaryKey = actualColumns
      .filter(column => Number(column.pk) > 0)
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map(column => column.name);
    if (JSON.stringify(actualPrimaryKey) !== JSON.stringify(expected.primaryKey)) {
      problems.push(`incompatible primary key for ${table}: expected (${expected.primaryKey.join(', ')}), found (${actualPrimaryKey.join(', ')})`);
    }
  }

  if (problems.length) {
    throw new Error(`Production database schema is incomplete or incompatible: ${problems.join('; ')}. Refusing all startup schema changes, migrations, and seed operations.`);
  }
  return true;
}

module.exports = { REQUIRED_SCHEMA, sqliteAffinity, validateExistingSchema };
