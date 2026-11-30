'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { validateExistingSchema } = require('../database-schema');
const { createRequiredSchema } = require('./database-schema-fixture');

test('accepts the complete required application schema and compatible column affinities', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRequiredSchema(db);
    assert.equal(validateExistingSchema(db), true);
  } finally {
    db.close();
  }
});

test('rejects a missing required application table', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRequiredSchema(db, { omitTable: 'enquiry_devices' });
    assert.throws(() => validateExistingSchema(db), /missing table enquiry_devices/);
  } finally {
    db.close();
  }
});

test('rejects a missing required application column', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRequiredSchema(db, { omitColumn: { table: 'rooms', column: 'inventory_count' } });
    assert.throws(() => validateExistingSchema(db), /missing column rooms.inventory_count/);
  } finally {
    db.close();
  }
});

test('rejects an incompatible SQLite column affinity', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRequiredSchema(db, { wrongType: { table: 'staff', column: 'username', type: 'INTEGER' } });
    assert.throws(() => validateExistingSchema(db), /incompatible type for staff.username/);
  } finally {
    db.close();
  }
});

test('accepts legacy INTEGER affinity for enquiries.client_id', () => {
  const db = new DatabaseSync(':memory:');
  try {
    createRequiredSchema(db, { wrongType: { table: 'enquiries', column: 'client_id', type: 'INTEGER' } });
    assert.equal(validateExistingSchema(db), true);
  } finally {
    db.close();
  }
});

test('rejects an incompatible primary key definition', () => {
  const db = new DatabaseSync(':memory:');
  try {
    // Build all tables, then replace the expected key with an incompatible schema.
    createRequiredSchema(db);
    db.exec('ALTER TABLE "web_sessions" RENAME TO "web_sessions_old"');
    db.exec('CREATE TABLE "web_sessions" ("sid" TEXT, "sess" TEXT, "expire" INTEGER)');
    assert.throws(() => validateExistingSchema(db), /incompatible primary key for web_sessions/);
  } finally {
    db.close();
  }
});
