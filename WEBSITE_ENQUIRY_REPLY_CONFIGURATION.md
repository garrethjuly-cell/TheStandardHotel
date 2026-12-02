# Website enquiry contact and reply configuration

The website enquiry popup now submits a guest name, phone number, optional email address, and the enquiry message as separate fields.

## Phone numbers

The backend stores validated phone numbers in E.164 form. Zimbabwean local 10-digit numbers beginning with 0 are normalized using country code +263. Explicitly international numbers are preserved. WhatsApp provider requests and wa.me fallback URLs use the international digits without a leading plus sign.

## WhatsApp delivery

Website enquiries with a valid saved phone number can use the staff WhatsApp reply endpoint without a reply-lock token. The legacy lock contract remains enabled for WhatsApp Business inbound enquiries so currently installed Android clients remain compatible.

WhatsApp Business Platform policy still applies: a business-initiated message to a person who has not messaged the business may require documented opt-in and an approved message template, depending on the provider and conversation window. Correct phone formatting alone does not override those rules.

## Email delivery

The staff email reply endpoint uses Resend. Configure these Railway variables privately in Railway:

- RESEND_API_KEY
- RESEND_FROM_EMAIL — a sender address verified in the Resend account

If either is missing, the endpoint returns HTTP 503 and does not mark the reply as sent. Provider rejection or network failure also does not create a sent audit event.

No credentials are included in this repository change.

## Staff workspace

After this change is deployed, authorised staff can open the Enquiries tab in staff.html. Website WhatsApp replies use the saved guest number; if Evolution delivery is unavailable, the page opens a WhatsApp draft and the staff member must review and tap Send. Email replies are available when the guest supplied an email address and the Resend configuration is complete.

When Resend is not configured, the staff inbox now opens a pre-addressed mail draft in the device's default email application. Staff must review and tap Send; the system records this as a handoff, not as a sent email. Configuring Resend enables server-side sending and provider-accepted sent audit events.
