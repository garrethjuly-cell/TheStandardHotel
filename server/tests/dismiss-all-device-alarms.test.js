'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { dismissAllDeviceAlarms } = require('../enquiry-alarm-service');

test('dismiss all alarms is scoped to the authenticated registered device and records accountability', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE enquiries(id INTEGER PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE enquiry_devices(
      device_id TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, active INTEGER NOT NULL
    );
    CREATE TABLE enquiry_alarms(
      id INTEGER PRIMARY KEY AUTOINCREMENT, enquiry_id INTEGER NOT NULL,
      device_id TEXT NOT NULL, dismissed_at TEXT,
      dismissed_by_staff_id INTEGER, dismissed_by_username TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(enquiry_id, device_id)
    );
    INSERT INTO staff VALUES (1, 'reception-a'), (2, 'reception-b');
    INSERT INTO enquiries VALUES (1, 'One', 'new'), (2, 'Two', 'new');
    INSERT INTO enquiry_devices VALUES ('device-a-0000001', 1, 1), ('device-b-0000001', 2, 1);
    INSERT INTO enquiry_alarms(enquiry_id, device_id) VALUES
      (1, 'device-a-0000001'), (2, 'device-a-0000001'),
      (1, 'device-b-0000001'), (2, 'device-b-0000001');
  `);
  const audit = [];
  try {
    const result = dismissAllDeviceAlarms(db, (...args) => audit.push(args), 1, 'device-a-0000001', 'reception-a');
    assert.equal(result.dismissedCount, 2);
    assert.deepEqual(result.affectedEnquiryIds, [1, 2]);
    assert.equal(result.deviceHasRemainingAlarms, false);
    assert.deepEqual(result.activeAlarmEnquiryIds, []);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiry_alarms WHERE device_id='device-a-0000001' AND dismissed_at IS NOT NULL").get().n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiry_alarms WHERE device_id='device-b-0000001' AND dismissed_at IS NULL").get().n, 2);
    assert.equal(audit.length, 2);
    assert.ok(audit.every(entry => entry[0] === 1 && entry[1] === 'enquiry.alarm_dismissed'));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM enquiries WHERE status='new'").get().n, 2, 'enquiry statuses are not changed');
    assert.throws(
      () => dismissAllDeviceAlarms(db, () => {}, 2, 'device-a-0000001', 'reception-b'),
      { name: 'DeviceRegistrationError' }
    );
  } finally {
    db.close();
  }
});
