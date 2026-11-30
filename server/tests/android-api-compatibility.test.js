'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { installAndroidCompatibility } = require('../android-api-compatibility');

function fixture(fetchImpl = async () => ({ ok: true })) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(7, 'reception-a');
    CREATE TABLE enquiries(id INTEGER PRIMARY KEY, message TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, sender_name TEXT, sender_phone TEXT, sender_jid TEXT);
    INSERT INTO enquiries(id,message,status,source,sender_name,sender_phone,sender_jid) VALUES
      (41,'Incoming question','resolved','whatsapp_business','Guest','263771234567','263771234567@s.whatsapp.net'),
      (42,'Open question','new','whatsapp_business','Guest','263771234567','263771234567@s.whatsapp.net');
    CREATE TABLE whatsapp_webhook_events(event_id TEXT PRIMARY KEY,enquiry_id INTEGER NOT NULL,received_at TEXT DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO whatsapp_webhook_events(event_id,enquiry_id) VALUES('test-instance:message-41',41);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_staff_id INTEGER,action TEXT,target_type TEXT,target_id TEXT,details_json TEXT DEFAULT '{}',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO audit_log(actor_staff_id,action,target_type,target_id,details_json) VALUES(7,'enquiry.status_updated','enquiry','41','{"to":"resolved","actor_username":"reception-a"}');
  `);
  const routes = { get: {}, post: {} };
  const app = { get: (path, ...handlers) => { routes.get[path] = handlers.at(-1); }, post: (path, ...handlers) => { routes.post[path] = handlers.at(-1); } };
  const audits = [];
  installAndroidCompatibility(app, db, () => (_req,_res,next) => next && next(), (...args) => audits.push(args), fetchImpl);
  return { db, routes, audits };
}
function response() {
  return { code: 200, body: null, status(code) { this.code = code; return this; }, set() { return this; }, json(value) { this.body = value; return this; } };
}

test('resolved history returns Android fields and excludes handoff messages from reply text', async () => {
  const { db, routes } = fixture();
  db.prepare("INSERT INTO whatsapp_reply_messages(enquiry_id,staff_id,staff_username,message,delivery_status,delivery_provider) VALUES(41,7,'reception-a','Reply delivered','sent','evolution_api')").run();
  db.prepare("INSERT INTO whatsapp_reply_messages(enquiry_id,staff_id,staff_username,message,delivery_status,delivery_provider) VALUES(41,7,'reception-a','Fallback not sent','handoff','whatsapp_app_fallback')").run();
  const res = response();
  await routes.get['/api/staff/resolved-enquiries']({},res);
  assert.equal(res.code,200);
  assert.equal(res.body.enquiries[0].id,41);
  assert.equal(res.body.enquiries[0].reply_text,'Reply delivered');
  assert.equal(res.body.enquiries[0].replying_staff_username,'reception-a');
  db.close();
});

test('mark-read stores per-staff state and sends the Evolution read receipt when configured', async () => {
  const old = { url: process.env.EVOLUTION_API_URL, key: process.env.EVOLUTION_API_KEY, instance: process.env.EVOLUTION_INSTANCE };
  process.env.EVOLUTION_API_URL='https://evolution.example'; process.env.EVOLUTION_API_KEY='test-key'; process.env.EVOLUTION_INSTANCE='test-instance';
  let outbound;
  const { db, routes, audits } = fixture(async (url, options) => { outbound={url,options}; return {ok:true}; });
  const res = response();
  await routes.post['/api/staff/enquiries/:id/read']({params:{id:'41'},session:{staff:{id:7}}},res);
  assert.equal(res.code,200);
  assert.equal(res.body.whatsapp_read_receipt_sent,true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM enquiry_staff_reads WHERE enquiry_id=41 AND staff_id=7').get().n,1);
  assert.equal(outbound.url.endsWith('/chat/markMessageAsRead/test-instance'), true);
  assert.equal(JSON.parse(outbound.options.body).readMessages[0].id,'message-41');
  assert.equal(audits[0][1],'enquiry.read');
  db.close();
  for (const [key,value] of Object.entries(old)) { const name={url:'EVOLUTION_API_URL',key:'EVOLUTION_API_KEY',instance:'EVOLUTION_INSTANCE'}[key]; if(value===undefined) delete process.env[name]; else process.env[name]=value; }
});

test('typing presence validates state and calls the configured Evolution instance', async () => {
  const old = { url: process.env.EVOLUTION_API_URL, key: process.env.EVOLUTION_API_KEY, instance: process.env.EVOLUTION_INSTANCE };
  process.env.EVOLUTION_API_URL='https://evolution.example'; process.env.EVOLUTION_API_KEY='test-key'; process.env.EVOLUTION_INSTANCE='test-instance';
  let outbound;
  const { db, routes } = fixture(async (url, options) => { outbound={url,options}; return {ok:true}; });
  const res = response();
  await routes.post['/api/staff/enquiries/:id/presence']({params:{id:'42'},body:{presence:'composing'}},res);
  assert.equal(res.code,200);
  assert.equal(JSON.parse(outbound.options.body).number,'263771234567');
  assert.equal(JSON.parse(outbound.options.body).presence,'composing');
  const invalid = response();
  await routes.post['/api/staff/enquiries/:id/presence']({params:{id:'42'},body:{presence:'online'}},invalid);
  assert.equal(invalid.code,400);
  db.close();
  for (const [key,value] of Object.entries(old)) { const name={url:'EVOLUTION_API_URL',key:'EVOLUTION_API_KEY',instance:'EVOLUTION_INSTANCE'}[key]; if(value===undefined) delete process.env[name]; else process.env[name]=value; }
});
