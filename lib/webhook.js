// lib/webhook.js — inbound webhook signature verification (ported rigor from
// the noimos rebuild: fail-closed HMAC, timing-safe compare).
// Meta/Kapso sign with X-Hub-Signature-256: sha256=<HMAC_SHA256(rawBody, secret)>.
// Secret: META_APP_SECRET (Meta Cloud API) or WEBHOOK_SECRET (Kapso/generic).
// If neither is set, verification is skipped (local dev / pilot) but
// logged loudly; once set, bad/missing signatures are rejected.
const crypto = require("crypto");

function verifyWebhookSignature(rawBody, signatureHeader, secret = process.env.META_APP_SECRET || process.env.WEBHOOK_SECRET) {
  if (!secret) return { ok: true, skipped: true };
  if (!rawBody || !signatureHeader) return { ok: false, skipped: false };
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signatureHeader));
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b), skipped: false };
}

module.exports = { verifyWebhookSignature };
