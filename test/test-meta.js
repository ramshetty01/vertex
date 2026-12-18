// test-meta.js — Meta WhatsApp Cloud API provider, fully offline (mock fetch).
process.env.MESSAGING_PROVIDER = "meta";
process.env.META_ACCESS_TOKEN = "test-token";
process.env.META_PHONE_NUMBER_ID = "1234567890";
process.env.META_VERIFY_TOKEN = "verify-me";
process.env.META_APP_SECRET = "app-secret";

const crypto = require("crypto");
const messaging = require("../lib/messaging");
const { verifyWebhookSignature } = require("../lib/webhook");

let pass = true;
const check = (n, ok) => { console.log(`  ${ok ? "✅" : "❌"} ${n}`); if (!ok) pass = false; };

// ---- mock fetch ----
const calls = [];
global.fetch = async (url, options = {}) => {
  calls.push({ url: String(url), options });
  if (String(url).endsWith("/media-1")) {
    return { ok: true, json: async () => ({ url: "https://lookaside.example/resume.pdf" }) };
  }
  if (String(url).includes("lookaside.example")) {
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode("%PDF-fake").buffer };
  }
  return { ok: true, json: async () => ({ messages: [{ id: "wamid.1" }] }) };
};

const wrap = (value) => ({ body: { object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field: "messages", value }] }] } });

(async () => {
  check("provider is meta/request", messaging.provider === "meta" && messaging.kind === "request");

  // ---- GET verification handshake ----
  const good = messaging.verifyWebhook({ "hub.mode": "subscribe", "hub.verify_token": "verify-me", "hub.challenge": "42" });
  check("verify: correct token echoes challenge", good.ok && good.challenge === "42");
  check("verify: wrong token rejected", !messaging.verifyWebhook({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "42" }).ok);
  check("verify: wrong mode rejected", !messaging.verifyWebhook({ "hub.mode": "x", "hub.verify_token": "verify-me", "hub.challenge": "42" }).ok);

  // ---- inbound parsing ----
  const text = messaging.parseInbound(wrap({ messages: [{ from: "919876543210", type: "text", text: { body: " hi " } }] }));
  check("inbound text parsed", text.from === "919876543210" && text.text === "hi" && text.numMedia === 0);

  const btn = messaging.parseInbound(wrap({ messages: [{ from: "91", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "1", title: "Interested" } } }] }));
  check("inbound button_reply id as text", btn.text === "1");
  const list = messaging.parseInbound(wrap({ messages: [{ from: "91", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "r_salary", title: "Salary" } } }] }));
  check("inbound list_reply id as text", list.text === "r_salary");
  const quick = messaging.parseInbound(wrap({ messages: [{ from: "91", type: "button", button: { payload: "1", text: "Interested" } }] }));
  check("inbound template quick-reply payload", quick.text === "1");

  const doc = messaging.parseInbound(wrap({ messages: [{ from: "91", type: "document", document: { id: "media-1", mime_type: "application/pdf", filename: "resume.pdf" } }] }));
  check("inbound document media", doc.numMedia === 1 && doc.mediaType === "application/pdf");
  const buf = await doc.downloadMedia();
  check("document download via media lookup", buf.toString() === "%PDF-fake");
  check("media calls bearer-authed", calls.slice(-2).every((c) => c.options.headers.Authorization === "Bearer test-token"));

  check("status callback ignored", messaging.parseInbound(wrap({ statuses: [{ id: "wamid.1", status: "delivered" }] })) === null);
  check("empty/garbage ignored", messaging.parseInbound({ body: {} }) === null && messaging.parseInbound({}) === null);

  // ---- outbound ----
  calls.length = 0;
  await messaging.sendMessage("whatsapp:+91 98765-43210", "hello");
  let c = calls[0];
  let payload = JSON.parse(c.options.body);
  check("send text URL v21.0 phone id", c.url === "https://graph.facebook.com/v21.0/1234567890/messages");
  check("send text bearer + payload", c.options.headers.Authorization === "Bearer test-token" &&
    payload.messaging_product === "whatsapp" && payload.to === "919876543210" &&
    payload.type === "text" && payload.text.body === "hello");

  await messaging.sendTemplate("919876543210", "job_alert", "en", [{ type: "body", parameters: [{ type: "text", text: "3" }] }]);
  payload = JSON.parse(calls[1].options.body);
  check("send template payload", payload.type === "template" && payload.template.name === "job_alert" &&
    payload.template.language.code === "en" && payload.template.components[0].parameters[0].text === "3");

  await messaging.sendInteractive("919876543210", { body: "Pick", buttons: [{ id: "1", title: "✅ Interested" }] });
  payload = JSON.parse(calls[2].options.body);
  check("send interactive buttons", payload.type === "interactive" &&
    payload.interactive.action.buttons[0].reply.id === "1");

  // API error surfaces (not swallowed)
  global.fetch = async () => ({ ok: false, status: 401, text: async () => "bad token" });
  let threw = false;
  try { await messaging.sendMessage("91", "x"); } catch (e) { threw = /401/.test(e.message); }
  check("graph error throws with status", threw);

  // ---- signature with META_APP_SECRET (default secret resolution) ----
  const body = Buffer.from('{"entry":[]}');
  const sig = "sha256=" + crypto.createHmac("sha256", "app-secret").update(body).digest("hex");
  check("signature ok with META_APP_SECRET", verifyWebhookSignature(body, sig).ok);
  check("signature bad rejected", !verifyWebhookSignature(body, "sha256=bad").ok);

  // Kapso provider still present/working shape
  check("kapso provider retained", !!messaging._providers.kapso && !!messaging._providers.twilio);

  console.log(pass ? "\n✅ meta eval PASSED" : "\n❌ meta eval FAILED");
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
