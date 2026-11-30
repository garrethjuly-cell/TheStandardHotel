'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('../sqlite-adapter');
const { installWhatsAppReply } = require('../whatsapp-reply');

function fixture(sendText = async () => ({ sent: true, providerMessageId: 'provider-message-1' }), writeAudit = () => {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE staff(id INTEGER PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO staff VALUES(1,'reception-a'),(2,'reception-b');
    CREATE TABLE enquiries(
      id INTEGER PRIMARY KEY, message TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sender_name TEXT, sender_phone TEXT,
      sender_jid TEXT, client_id TEXT, whatsapp_message_timestamp INTEGER,
      whatsapp_message_at TEXT, whatsapp_message_at_harare TEXT
    );
    INSERT INTO enquiries VALUES(55,'Guest question','whatsapp_business','new',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'Guest','263771234567','263771234567@s.whatsapp.net','SHR-1',1796032800,'2026-11-30T00:00:00.000Z','2026-11-30 02:00:00');
    CREATE TABLE enquiry_devices(device_id TEXT PRIMARY KEY,staff_id INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1);
    INSERT INTO enquiry_devices VALUES('device-00000001',1,1),('device-00000002',2,1);
    CREATE TABLE enquiry_alarms(
      id INTEGER PRIMARY KEY,enquiry_id INTEGER NOT NULL,device_id TEXT NOT NULL,dismissed_at TEXT,
      dismissed_by_staff_id INTEGER,dismissed_by_username TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO enquiry_alarms(enquiry_id,device_id) VALUES(55,'device-00000001'),(55,'device-00000002');
    CREATE TABLE whatsapp_webhook_events(event_id TEXT PRIMARY KEY,enquiry_id INTEGER NOT NULL,received_at TEXT DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO whatsapp_webhook_events(event_id,enquiry_id) VALUES('instance:inbound-55',55);
    CREATE TABLE audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,actor_staff_id INTEGER,action TEXT,target_type TEXT,target_id TEXT,details_json TEXT DEFAULT '{}',created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  `);
  const routes = { get: {}, post: {} };
  const app = { get: (path,...handlers) => { routes.get[path]=handlers.at(-1); }, post: (path,...handlers) => { routes.post[path]=handlers.at(-1); } };
  const audits=[];
  installWhatsAppReply(app,db,()=> (_req,_res,next)=>next&&next(),writeAudit || ((...args)=>audits.push(args)),{sendText,notifyAlarmDismissal:async()=>{}});
  return {db,routes,audits};
}
function response() {
  return {code:200,body:null,status(code){this.code=code;return this;},set(){return this;},json(value){this.body=value;return this;}};
}
function request(body={},staffId=1,deviceId='device-00000001') {
  return {params:{id:'55'},body,session:{staff:{id:staffId,username:staffId===1?'reception-a':'reception-b'}},get(){return undefined;}};
}
async function acquire(routes,staffId=1,deviceId='device-00000001') {
  const res=response();
  await routes.post['/api/staff/enquiries/:id/reply-lock'](request({action:'acquire',device_id:deviceId},staffId,deviceId),res);
  assert.equal(res.code,200);
  return res.body.lock_token;
}

test('confirmed Evolution reply resolves, archives client attribution and copies complete reply history', async () => {
  const {db,routes}=fixture();
  const token=await acquire(routes);
  const res=response();
  await routes.post['/api/staff/enquiries/:id/reply'](request({message:'Thank you',device_id:'device-00000001',lock_token:token,request_key:'reply-key-00000001'}),res);
  assert.equal(res.code,200);
  assert.equal(res.body.sent,true);
  assert.equal(res.body.status,'resolved');
  const archive=db.prepare('SELECT * FROM resolved_enquiries').get();
  assert.equal(archive.client_id,'SHR-1');
  assert.equal(archive.replying_staff_username,'reception-a');
  assert.equal(archive.reply_text,'Thank you');
  const history=db.prepare('SELECT * FROM resolved_enquiry_replies WHERE archive_id=?').all(archive.archive_id);
  assert.equal(history.length,1);
  assert.equal(history[0].provider_message_id,'provider-message-1');
  assert.equal(db.prepare("SELECT state FROM whatsapp_reply_attempts WHERE idempotency_key='reply-key-00000001'").get().state,'sent');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM enquiry_alarms WHERE dismissed_at IS NOT NULL').get().n,2);
  db.close();
});

test('same idempotency key returns the archived result without a second provider send', async () => {
  let sends=0;
  const {db,routes}=fixture(async()=>{sends++;return {sent:true,providerMessageId:'provider-message-2'};});
  const token=await acquire(routes);
  const body={message:'Thank you',device_id:'device-00000001',lock_token:token,request_key:'reply-key-00000002'};
  const first=response(); await routes.post['/api/staff/enquiries/:id/reply'](request(body),first);
  const second=response(); await routes.post['/api/staff/enquiries/:id/reply'](request(body),second);
  assert.equal(first.code,200);
  assert.equal(second.code,200);
  assert.equal(second.body.duplicate,true);
  assert.equal(sends,1);
  db.close();
});

test('reply is rejected while another registered staff device owns the composer lock', async () => {
  const {db,routes}=fixture();
  const token=await acquire(routes,1,'device-00000001');
  const res=response();
  await routes.post['/api/staff/enquiries/:id/reply'](request({message:'Competing reply',device_id:'device-00000002',lock_token:'not-the-owner',request_key:'reply-key-00000003'},2,'device-00000002'),res);
  assert.equal(res.code,409);
  assert.equal(res.body.code,'REPLY_LOCKED');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM whatsapp_reply_attempts').get().n,0);
  db.close();
});

test('WhatsApp app fallback is recorded as a handoff but does not resolve or archive the enquiry', async () => {
  const {db,routes}=fixture(async()=>({sent:false,ambiguous:false,fallbackUrl:'https://wa.me/263771234567?text=Hello'}));
  const token=await acquire(routes);
  const res=response();
  await routes.post['/api/staff/enquiries/:id/reply'](request({message:'Hello',device_id:'device-00000001',lock_token:token,request_key:'reply-key-00000004'}),res);
  assert.equal(res.code,200);
  assert.equal(res.body.sent,false);
  assert.equal(db.prepare('SELECT status FROM enquiries WHERE id=55').get().status,'new');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM resolved_enquiries').get().n,0);
  assert.equal(db.prepare("SELECT delivery_status FROM whatsapp_reply_messages").get().delivery_status,'handoff');
  db.close();
});

test('ambiguous Evolution outcome blocks retries and is never treated as delivered', async () => {
  const {db,routes}=fixture(async()=>({sent:false,ambiguous:true,reason:'timeout'}));
  const token=await acquire(routes);
  const res=response();
  await routes.post['/api/staff/enquiries/:id/reply'](request({message:'Hello',device_id:'device-00000001',lock_token:token,request_key:'reply-key-00000005'}),res);
  assert.equal(res.code,502);
  assert.equal(res.body.code,'OUTCOME_UNKNOWN');
  assert.equal(db.prepare('SELECT status FROM enquiries WHERE id=55').get().status,'new');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM resolved_enquiries').get().n,0);
  const retry=response();
  await routes.post['/api/staff/enquiries/:id/reply'](request({message:'Hello again',device_id:'device-00000001',lock_token:token,request_key:'reply-key-00000006'}),retry);
  assert.equal(retry.code,409);
  db.close();
});
