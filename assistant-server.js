import { createHmac, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = dirname(fileURLToPath(import.meta.url));
const MODEL = "models/gemini-3.8-live";
const SECTION_TOOL = {
  functionDeclarations: [{
    name: "open_section",
    description: "افتح قسمًا محددًا في بوت قحطان بلس للمستخدم. لا تستخدم إلا عند طلب المستخدم فتح قسم أو الانتقال إليه.",
    parameters: {
      type: "OBJECT",
      properties: {
        section: {
          type: "STRING",
          description: "القسم المطلوب فتحه",
          enum: ["rashq", "telegram", "instagram", "youtube", "tiktok", "facebook", "snapchat", "whatsapp", "twitter", "threads", "games", "subscriptions", "tools", "favorites", "balance", "orders", "support", "main"]
        }
      },
      required: ["section"]
    }
  }]
};
const SYSTEM_TEXT = "أنت مساعد صوتي عربي لبوت قحطان بلس لخدمات الرشق والاشتراكات. تحدث بلهجة عربية واضحة ولطيفة وبإجابات موجزة. افهم العربية المنطوقة حتى مع اختلاف اللهجات. عندما يطلب المستخدم فتح قسم في البوت، استدعِ أداة open_section بالقسم المناسب ولا تقل إنك فتحته قبل نجاح الأداة. اشرح استخدام الخدمات والأسعار فقط إذا كانت البيانات متاحة في المحادثة؛ لا تخترع أسعارًا أو مخزونًا. لا تنفذ شراءً أو خصمًا أو تحويلًا أو إلغاءً أو تعديلًا للحساب عبر الكلام. وجّه المستخدم لتأكيد أي طلب من أزرار البوت. لا تطلب كلمة مرور أو مفتاح API أو بيانات دفع.";
const LIVE_CONFIG = {
  responseModalities: ["AUDIO"],
  speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
  systemInstruction: { parts: [{ text: SYSTEM_TEXT }] },
  tools: [SECTION_TOOL],
  inputAudioTranscription: {},
  outputAudioTranscription: {}
};
const rateBuckets = new Map();

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(value));
}
function verifyInitData(initData, botToken) {
  if (typeof initData !== "string" || initData.length > 8192 || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash) || !Number.isFinite(authDate)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (authDate > now + 30 || now - authDate > 600) return null;
  const checkString = [...params.entries()].filter(([key]) => key !== "hash").sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expected = createHmac("sha256", secret).update(checkString).digest();
  const supplied = Buffer.from(hash, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const user = JSON.parse(params.get("user") || "{}");
    const id = Number(user.id);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
}
async function readBody(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 12_000) throw new Error("request_too_large");
  }
  return JSON.parse(body || "{}");
}
function allowedRate(userId, limit, windowMs) {
  const now = Date.now();
  const entry = rateBuckets.get(userId);
  if (!entry || now - entry.start >= windowMs) {
    rateBuckets.set(userId, { start: now, count: 1 });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

export async function handleAssistantHttpRequest(request, response, { botToken, geminiApiKey, openSection }) {
  const pathname = new URL(request.url || "/", "http://localhost").pathname;
  if (request.method === "GET" && pathname === "/assistant") {
    try {
      const html = await readFile(join(ROOT, "assistant-miniapp", "index.html"));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'self' https://telegram.org; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; connect-src 'self' wss://generativelanguage.googleapis.com https://generativelanguage.googleapis.com; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; frame-ancestors https://web.telegram.org https://*.telegram.org", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
      response.end(html);
    } catch { json(response, 500, { error: "assistant_page_unavailable" }); }
    return true;
  }
  if (request.method !== "POST" || !["/assistant/token", "/assistant/open-section"].includes(pathname)) return false;
  let body;
  try { body = await readBody(request); }
  catch { json(response, 400, { error: "invalid_request" }); return true; }
  const userId = verifyInitData(body.initData, botToken);
  if (!userId) { json(response, 401, { error: "telegram_auth_invalid_or_expired" }); return true; }
  if (pathname === "/assistant/token") {
    if (!geminiApiKey) { json(response, 503, { error: "gemini_not_configured" }); return true; }
    if (!allowedRate(userId, 8, 60_000)) { json(response, 429, { error: "rate_limited" }); return true; }
    const now = Date.now();
    const liveConnectConstraints = { model: MODEL, config: LIVE_CONFIG };
    const result = await fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": geminiApiKey },
      body: JSON.stringify({
        uses: 1,
        expireTime: new Date(now + 30 * 60_000).toISOString(),
        newSessionExpireTime: new Date(now + 5 * 60_000).toISOString(),
        liveConnectConstraints
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const data = await result.json().catch(() => ({}));
    if (!result.ok || !data.name) {
      console.error("Gemini ephemeral-token request failed:", result.status, String(data.error?.message || "unknown error").slice(0, 240));
      json(response, 502, { error: "gemini_token_creation_failed" });
      return true;
    }
    json(response, 200, { token: data.name, model: MODEL, config: LIVE_CONFIG });
    return true;
  }
  if (!allowedRate(userId, 20, 60_000)) { json(response, 429, { error: "rate_limited" }); return true; }
  const section = String(body.section || "");
  const allowedSections = new Set(["rashq", "telegram", "instagram", "youtube", "tiktok", "facebook", "snapchat", "whatsapp", "twitter", "threads", "games", "subscriptions", "tools", "favorites", "balance", "orders", "support", "main"]);
  if (!allowedSections.has(section)) { json(response, 400, { error: "section_not_allowed" }); return true; }
  try {
    const result = await openSection(userId, section);
    json(response, 200, { ok: true, result });
  } catch (error) {
    console.error("Assistant section action failed:", error instanceof Error ? error.message : "unknown error");
    json(response, 500, { error: "section_open_failed" });
  }
  return true;
}
