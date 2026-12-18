// test-p0.js — regression tests for P0 fixes (fresh-clone, no keys needed).
const crypto = require("crypto");
const { stripHtml } = require("../lib/jobs");
const { truncateDescription } = require("../agents/matcher");
const { verifyWebhookSignature } = require("../lib/webhook");
let pass = true;
const check = (n, ok) => { console.log(`  ${ok ? "✅" : "❌"} ${n}`); if (!ok) pass = false; };

check("encoded tags stripped", stripHtml("&lt;p&gt;Build &amp; ship&lt;/p&gt;") === "Build & ship");
check("double-encoded stays literal", stripHtml("&amp;lt;b&amp;gt;") === "&lt;b&gt;");
check("numeric entities decoded", stripHtml("Caf&#233; &#x2014; role") === "Café — role");
check("plain html stripped", stripHtml("<p>Hello <b>world</b></p>") === "Hello world");

const long = "A".repeat(9000) + "REQUIREMENTS_AT_END";
const t = truncateDescription(long);
check("matcher keeps tail requirements", t.includes("REQUIREMENTS_AT_END") && t.length <= 12030);
check("short JD untouched", truncateDescription("short") === "short");

const secret = "s3cret", body = Buffer.from('{"a":1}');
const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
check("webhook valid sig accepted", verifyWebhookSignature(body, sig, secret).ok);
check("webhook bad sig rejected", !verifyWebhookSignature(body, "sha256=bad", secret).ok);
check("webhook missing sig rejected when secret set", !verifyWebhookSignature(body, null, secret).ok);
check("webhook skipped when no secret", verifyWebhookSignature(body, null, "").skipped);

// Boot without LLM key must not crash at require-time.
delete process.env.NVIDIA_API_KEY;
try { require("../lib/llm"); check("llm require without key ok", true); }
catch (e) { check("llm require without key ok", false); }

console.log(pass ? "\n✅ p0 eval PASSED" : "\n❌ p0 eval FAILED");
process.exit(pass ? 0 : 1);
