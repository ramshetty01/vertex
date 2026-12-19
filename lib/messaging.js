// lib/messaging.js — ONE messaging gateway for all WhatsApp providers.
// Swap providers by setting MESSAGING_PROVIDER; nothing else in the app changes.
// (Same philosophy as lib/llm.js — provider details live in exactly one file.)
//
//   MESSAGING_PROVIDER=meta    -> Meta WhatsApp Cloud API direct (graph.facebook.com; native buttons/templates)
//   MESSAGING_PROVIDER=kapso   -> Kapso WhatsApp API (Meta Cloud-compatible; official, no daily cap, native buttons)
//   MESSAGING_PROVIDER=wwebjs  -> whatsapp-web.js, in-process, QR in terminal (unofficial; free, no cap; testing)
//   MESSAGING_PROVIDER=twilio  -> Twilio WhatsApp (sandbox = 9 msgs/day cap)
//
// Two provider shapes:
//   - Request providers (meta, kapso, twilio): WhatsApp POSTs to our express webhook.
//       parseInbound(req) -> normalized inbound | null
//   - Push providers (wwebjs): a persistent client emits messages.
//       init({ onMessage }) wires the client's message event to our handler.
//
// Normalized inbound object (both shapes produce this):
//   { from, text, numMedia, mediaType, downloadMedia: async () => Buffer }
//   (for a tapped button/list row, `text` is the option's id — e.g. "1" — so the
//    handler sees the same token whether the user tapped or typed it.)
//
// Common API:
//   parseInbound(req) | init({onMessage}) | sendMessage(to, body)
//   sendInteractive(to, { body, buttons? , list? })
//     buttons: [{ id, title }]  (max 3)  |  list: { button, rows: [{ id, title }] }
//     Non-native providers fall back to numbered text automatically.

// Fallback: render an interactive spec as plain text (body + numbered options).
function renderInteractiveText(spec) {
  const opts = spec.buttons || (spec.list && spec.list.rows) || [];
  const lines = opts.map((o) => `*${o.id}* — ${o.title}`).join("\n");
  return lines ? `${spec.body}\n\n${lines}` : spec.body;
}

const axios = require("axios");

const PROVIDER = (process.env.MESSAGING_PROVIDER || "twilio").toLowerCase();

// ---------------- Twilio ----------------
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_FROM = process.env.TWILIO_FROM || "whatsapp:+14155238886"; // sandbox sender
let twilioClient = null;
function getTwilio() {
  if (!twilioClient) twilioClient = require("twilio")(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
  return twilioClient;
}

// ---------------- Kapso (Meta Cloud API-compatible proxy) ----------------
const KAPSO_API_URL = (process.env.KAPSO_API_URL || "https://api.kapso.ai").replace(/\/$/, "");
const KAPSO_API_KEY = process.env.KAPSO_API_KEY || "";
const KAPSO_PHONE_NUMBER_ID = process.env.KAPSO_PHONE_NUMBER_ID || "";
const kapsoHeaders = { "X-API-Key": KAPSO_API_KEY };

async function fetchBuffer(url, headers, extra) {
  const res = await axios.get(url, { responseType: "arraybuffer", headers, ...(extra || {}) });
  return Buffer.from(res.data);
}


// ---------------- Meta WhatsApp Cloud API (direct) ----------------
// Docs: POST https://graph.facebook.com/v21.0/{phone-number-id}/messages
//       Authorization: Bearer {META_ACCESS_TOKEN}
// Webhook payload: entry[].changes[].value.{messages[],statuses[]}
// Media: GET /v21.0/{media-id} -> {url}, then GET url (both Bearer-authed).
const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN || "";
const META_PHONE_NUMBER_ID = process.env.META_PHONE_NUMBER_ID || "";
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || "";
const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || "v21.0";
const META_GRAPH_URL = (process.env.META_GRAPH_URL || "https://graph.facebook.com").replace(/\/$/, "");

// Meta wants bare digits (country code + number); tolerate whatsapp:+ / + / @c.us forms.
function normalizeMetaTo(to) {
  return String(to || "").replace(/^whatsapp:/i, "").replace(/@.*$/, "").replace(/\D/g, "");
}

// GET /webhook verification handshake. Returns {ok, challenge}.
function verifyMetaWebhook(query = {}) {
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];
  const ok = mode === "subscribe" && !!META_VERIFY_TOKEN && token === META_VERIFY_TOKEN;
  return { ok, challenge: ok ? String(challenge ?? "") : null };
}

async function metaFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${META_ACCESS_TOKEN}`, ...(options.headers || {}) },
  });
  if (!res.ok) {
    let detail = "";
    try { detail = await res.text(); } catch {}
    throw new Error(`Meta Graph API ${res.status}: ${detail.slice(0, 300)}`);
  }
  return res;
}

const providers = {
  twilio: {
    kind: "request",
    parseInbound(req) {
      const from = req.body.From;
      if (!from) return null;
      const numMedia = parseInt(req.body.NumMedia || "0", 10);
      const mediaUrl = req.body.MediaUrl0 || null;
      return {
        from,
        text: (req.body.Body || "").trim(),
        numMedia,
        mediaType: req.body.MediaContentType0 || null,
        downloadMedia: () =>
          fetchBuffer(mediaUrl, undefined, {
            auth: { username: TWILIO_ACCOUNT_SID, password: TWILIO_AUTH_TOKEN },
          }),
      };
    },
    async sendMessage(to, body) {
      await getTwilio().messages.create({ from: TWILIO_FROM, to, body });
    },
    async sendInteractive(to, spec) {
      await this.sendMessage(to, renderInteractiveText(spec)); // no native buttons on sandbox
    },
  },


  meta: {
    kind: "request",
    verifyWebhook: verifyMetaWebhook,
    parseInbound(req) {
      const body = req.body || {};
      const entries = Array.isArray(body.entry) ? body.entry : [];
      for (const entry of entries) {
        for (const change of entry.changes || []) {
          const value = change.value || {};
          // Status callbacks (sent/delivered/read/failed) carry no messages: ignore safely.
          const messages = Array.isArray(value.messages) ? value.messages : [];
          const msg = messages[0];
          if (!msg || !msg.from) continue;
          let text = "";
          let media = null;
          if (msg.type === "text") text = (msg.text && msg.text.body) || "";
          else if (msg.type === "interactive" && msg.interactive) {
            const rep = msg.interactive.button_reply || msg.interactive.list_reply || {};
            text = rep.id || rep.title || "";
          } else if (msg.type === "button" && msg.button) {
            text = msg.button.payload || msg.button.text || ""; // template quick-reply
          } else if (["document", "image", "audio", "video", "sticker"].includes(msg.type)) {
            media = msg[msg.type] || {};
            text = media.caption || "";
          } else {
            continue; // reactions, locations, system events, etc. — not handled, ack & ignore
          }
          const mediaId = media && media.id;
          return {
            from: msg.from, // digits, e.g. "9198XXXXXXXX"
            text: String(text).trim(),
            numMedia: mediaId ? 1 : 0,
            mediaType: mediaId ? media.mime_type || (msg.type === "document" ? "application/pdf" : null) : null,
            downloadMedia: async () => {
              if (!mediaId) throw new Error("no media on this message");
              const metaRes = await metaFetch(`${META_GRAPH_URL}/${META_GRAPH_VERSION}/${mediaId}`);
              const { url } = await metaRes.json();
              if (!url) throw new Error("Meta media lookup returned no url");
              const fileRes = await metaFetch(url);
              return Buffer.from(await fileRes.arrayBuffer());
            },
          };
        }
      }
      return null;
    },
    async sendMessage(to, body) {
      await this._post({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeMetaTo(to),
        type: "text",
        text: { preview_url: false, body },
      });
    },
    // Approved template — required to message outside the 24h customer-service window.
    async sendTemplate(to, name, languageCode = "en_US", components) {
      const template = { name, language: { code: languageCode } };
      if (components) template.components = components;
      await this._post({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeMetaTo(to),
        type: "template",
        template,
      });
    },
    async sendInteractive(to, spec) {
      let interactive;
      if (spec.buttons) {
        interactive = {
          type: "button",
          body: { text: spec.body },
          action: {
            buttons: spec.buttons.slice(0, 3).map((b) => ({
              type: "reply",
              reply: { id: b.id, title: String(b.title).slice(0, 20) },
            })),
          },
        };
      } else if (spec.list) {
        interactive = {
          type: "list",
          body: { text: spec.body },
          action: {
            button: spec.list.button || "Choose",
            sections: [{ rows: spec.list.rows.map((r) => ({ id: r.id, title: String(r.title).slice(0, 24) })) }],
          },
        };
      } else {
        return this.sendMessage(to, spec.body);
      }
      await this._post({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeMetaTo(to),
        type: "interactive",
        interactive,
      });
    },
    async _post(payload) {
      const res = await metaFetch(
        `${META_GRAPH_URL}/${META_GRAPH_VERSION}/${META_PHONE_NUMBER_ID}/messages`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }
      );
      return res.json().catch(() => ({}));
    },
  },

  kapso: {
    kind: "request",
    // Webhook event: whatsapp.message.received (payload may be top-level or under .data)
    parseInbound(req) {
      const body = req.body || {};
      const msg = body.message || (body.data && body.data.message);
      if (!msg || !msg.from) return null;
      const k = msg.kapso || {};
      if (k.direction && k.direction !== "inbound") return null; // ignore outbound echoes
      const hasMedia = !!(k.has_media && k.media_url);
      const md = k.media_data || {};
      // A tapped button/list row arrives as type "interactive"; use its id as text.
      let text = msg.text && msg.text.body ? msg.text.body : "";
      if (msg.type === "interactive" && msg.interactive) {
        const rep = msg.interactive.button_reply || msg.interactive.list_reply || {};
        text = rep.id || rep.title || "";
      }
      return {
        from: msg.from, // digits, e.g. "16315551181"
        text: text.trim(),
        numMedia: hasMedia ? 1 : 0,
        mediaType: hasMedia ? md.content_type || null : null,
        downloadMedia: () => fetchBuffer(k.media_url, kapsoHeaders),
      };
    },
    async sendMessage(to, body) {
      await this._post({ messaging_product: "whatsapp", to, type: "text", text: { body } });
    },
    async sendInteractive(to, spec) {
      let interactive;
      if (spec.buttons) {
        interactive = {
          type: "button",
          body: { text: spec.body },
          action: {
            buttons: spec.buttons.slice(0, 3).map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title },
            })),
          },
        };
      } else if (spec.list) {
        interactive = {
          type: "list",
          body: { text: spec.body },
          action: {
            button: spec.list.button || "Choose",
            sections: [{ rows: spec.list.rows.map((r) => ({ id: r.id, title: r.title })) }],
          },
        };
      } else {
        return this.sendMessage(to, spec.body);
      }
      await this._post({ messaging_product: "whatsapp", to, type: "interactive", interactive });
    },
    async _post(payload) {
      await axios.post(
        `${KAPSO_API_URL}/meta/whatsapp/v24.0/${KAPSO_PHONE_NUMBER_ID}/messages`,
        payload,
        { headers: { ...kapsoHeaders, "Content-Type": "application/json" } }
      );
    },
  },

  wwebjs: {
    kind: "push",
    _client: null,
    init({ onMessage }) {
      const { Client, LocalAuth } = require("whatsapp-web.js");
      const qrcode = require("qrcode-terminal");
      const client = new Client({
        authStrategy: new LocalAuth({ dataPath: "./.wwebjs_auth" }), // session persists across restarts
        puppeteer: { args: ["--no-sandbox", "--disable-setuid-sandbox"] },
      });
      client.on("qr", (qr) => {
        console.log("📱 Scan this QR in WhatsApp → Linked Devices:");
        qrcode.generate(qr, { small: true });
      });
      client.on("ready", () => console.log("✅ WhatsApp (wwebjs) connected and ready."));
      client.on("auth_failure", (m) => console.error("❌ wwebjs auth failure:", m));
      client.on("disconnected", (r) => console.error("⚠️ wwebjs disconnected:", r));
      // Only real user messages; drop status broadcasts and protocol/notification events.
      const ALLOWED_TYPES = ["chat", "document", "image", "audio", "ptt", "video"];
      client.on("message", async (msg) => {
        if (msg.fromMe || msg.isStatus || msg.from === "status@broadcast") return;
        if (msg.type && !ALLOWED_TYPES.includes(msg.type)) return; // e2e_notification, gp2, call_log, etc.
        const hasMedia = !!msg.hasMedia;
        const mimetype = msg._data && msg._data.mimetype;
        onMessage({
          from: msg.from, // "91XXXXXXXXXX@c.us"
          text: (msg.body || "").trim(),
          numMedia: hasMedia ? 1 : 0,
          // documents often expose mimetype; fall back to pdf for 'document' type
          mediaType: hasMedia ? mimetype || (msg.type === "document" ? "application/pdf" : msg.type) : null,
          downloadMedia: async () => {
            const media = await msg.downloadMedia();
            return Buffer.from(media.data, "base64");
          },
        });
      });
      this._client = client;
      client.initialize();
    },
    async sendMessage(to, body) {
      if (!this._client) throw new Error("wwebjs client not initialized");
      await this._client.sendMessage(to, body);
    },
    async sendInteractive(to, spec) {
      await this.sendMessage(to, renderInteractiveText(spec)); // buttons unreliable on wwebjs; use text
    },
  },
};

const active = providers[PROVIDER];
if (!active) throw new Error(`Unknown MESSAGING_PROVIDER: ${PROVIDER}`);
console.log(`💬 Messaging provider: ${PROVIDER} (${active.kind})`);

module.exports = {
  provider: PROVIDER,
  kind: active.kind,
  parseInbound: active.kind === "request" ? (req) => active.parseInbound(req) : () => null,
  init: active.kind === "push" ? (opts) => active.init(opts) : () => {},
  sendMessage: (to, body) => active.sendMessage(to, body),
  sendInteractive: (to, spec) =>
    active.sendInteractive
      ? active.sendInteractive(to, spec)
      : active.sendMessage(to, renderInteractiveText(spec)),
  // Meta-only extras (null/no-op on other providers):
  sendTemplate: (to, name, languageCode, components) =>
    active.sendTemplate
      ? active.sendTemplate(to, name, languageCode, components)
      : Promise.reject(new Error(`templates not supported by provider: ${PROVIDER}`)),
  verifyWebhook: (query) =>
    active.verifyWebhook ? active.verifyWebhook(query) : { ok: false, challenge: null },
  // Exposed for offline tests:
  _providers: providers,
  _normalizeMetaTo: normalizeMetaTo,
};
