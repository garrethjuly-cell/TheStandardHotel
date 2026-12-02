'use strict';

// An enquiry is closed to every reply channel once any staff member has
// successfully sent a reply or resolved the enquiry.
function isEnquiryReplyClosed(db, enquiryId) {
  const row = db.prepare(`
    SELECT e.status,
      EXISTS(
        SELECT 1 FROM audit_log a
        WHERE a.target_type='enquiry' AND a.target_id=?
          AND a.action IN ('enquiry.whatsapp_reply_sent','enquiry.email_reply_sent')
      ) AS has_confirmed_reply
    FROM enquiries e WHERE e.id=?
  `).get(String(enquiryId), enquiryId);
  return !row || row.status === 'resolved' || Boolean(row.has_confirmed_reply);
}

module.exports = { isEnquiryReplyClosed };
