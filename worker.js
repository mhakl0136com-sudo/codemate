import { DurableObject } from "cloudflare:workers";
import INDEX from "./index.html";
import ADMIN from "./admin.html";

const SYS =
  "أنت مدرس برمجة خبير ومتخصص في جافا سكربت. جاوب بنفس لغة السؤال. " +
  "لو السؤال اختيار من متعدد: احسب ناتج كل كود بدقة، واكتب في أول سطر " +
  "\"**الإجابة: رقم/حرف الاختيار**\" ثم سطرين يشرحوا السبب. " +
  "اكتب الكود داخل code blocks. لو الصورة أو الاختيارات ناقصة قل ذلك صراحة.";

/* ---------- التخزين: Durable Object بقاعدة SQLite ---------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const s = (this.sql = ctx.storage.sql);
    s.exec("CREATE TABLE IF NOT EXISTS cache(k TEXT PRIMARY KEY, v TEXT, ts INTEGER)");
    s.exec("CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY, seen INTEGER, n INTEGER)");
    s.exec("CREATE TABLE IF NOT EXISTS nd(name TEXT, d TEXT, n INTEGER, PRIMARY KEY(name,d))");
    s.exec("CREATE TABLE IF NOT EXISTS iph(ip TEXT, h TEXT, n INTEGER, PRIMARY KEY(ip,h))");
    s.exec("CREATE TABLE IF NOT EXISTS day(d TEXT PRIMARY KEY, n INTEGER)");
    s.exec("CREATE TABLE IF NOT EXISTS log(id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, name TEXT, q TEXT, img INTEGER)");
  }

  one(q, ...b) {
    const r = this.sql.exec(q, ...b).toArray();
    return r.length ? r[0] : null;
  }

  begin(a) {
    if (!a.img) {
      const c = this.one("SELECT v FROM cache WHERE k=?", a.k);
      if (c) return { hit: c.v };
    }
    const ih = this.one("SELECT n FROM iph WHERE ip=? AND h=?", a.ip, a.hour);
    if ((ih?.n || 0) >= a.perIp) return { err: "وصلت للحد في الساعة دي. جرب بعد شوية." };
    const dd = this.one("SELECT n FROM day WHERE d=?", a.day);
    if ((dd?.n || 0) >= a.cap) return { err: "الحد اليومي خلص. جرب بكرة." };
    const nn = this.one("SELECT n FROM nd WHERE name=? AND d=?", a.name, a.day);
    if ((nn?.n || 0) >= a.perName)
      return { err: `خلصت أسئلتك الجديدة النهاردة (${a.perName}). الأسئلة المتكررة لسه شغالة. جرب بكرة.` };
    return { ok: true };
  }

  finish(a) {
    const s = this.sql;
    if (!a.img) s.exec("INSERT OR REPLACE INTO cache VALUES(?,?,?)", a.k, a.v, a.now);
    s.exec("INSERT INTO iph VALUES(?,?,1) ON CONFLICT(ip,h) DO UPDATE SET n=n+1", a.ip, a.hour);
    s.exec("DELETE FROM iph WHERE h<?", a.hour);
    s.exec("INSERT INTO day VALUES(?,1) ON CONFLICT(d) DO UPDATE SET n=n+1", a.day);
    s.exec("INSERT INTO nd VALUES(?,?,1) ON CONFLICT(name,d) DO UPDATE SET n=n+1", a.name, a.day);
    s.exec("INSERT INTO users VALUES(?,?,1) ON CONFLICT(name) DO UPDATE SET seen=?, n=n+1", a.name, a.now, a.now);
    s.exec("INSERT INTO log(t,name,q,img) VALUES(?,?,?,?)", a.now, a.name, a.q, a.img ? 1 : 0);
    s.exec("DELETE FROM log WHERE id < (SELECT MAX(id) FROM log) - 300");
  }

  ping(name, now) {
    this.sql.exec("INSERT INTO users VALUES(?,?,0) ON CONFLICT(name) DO UPDATE SET seen=?", name, now, now);
  }

  admin(now, day) {
    const users = this.sql.exec("SELECT name, seen, n FROM users ORDER BY seen DESC").toArray()
      .map((u) => ({ name: u.name, ago: now - u.seen, n: u.n }));
    const log = this.sql.exec("SELECT t, name, q, img FROM log ORDER BY id DESC LIMIT 100").toArray()
      .map((l) => ({ t: l.t, name: l.name, q: l.q, img: !!l.img }));
    const today = this.one("SELECT n FROM day WHERE d=?", day);
    return { online: users.filter((u) => u.ago <= 75), users, log, today: today?.n || 0 };
  }
}

/* ---------- أدوات ---------- */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-access-code, x-admin-code",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", ...CORS } });
const page = (h) => new Response(h, { headers: { "content-type": "text/html; charset=utf-8" } });
const cleanName = (v) => (String(v || "").split(/\s+/).filter(Boolean).join(" ").slice(0, 30)) || "بدون اسم";
const norm = (t) => String(t).split(/\s+/).filter(Boolean).join(" ").toLowerCase();
const num = (v, d) => (Number.isFinite(parseInt(v)) ? parseInt(v) : d);

async function sha(s) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function cairo() {
  const d = new Date();
  const day = d.toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const hh = d.toLocaleTimeString("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", hour12: false }).slice(0, 2);
  return { day, hour: `${day}T${hh}`, now: Math.floor(d.getTime() / 1000) };
}

/* ---------- المسارات ---------- */
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const store = env.STORE.get(env.STORE.idFromName("main"));
    const t = cairo();

    if (req.method === "GET" && (p === "/" || p === "/index.html")) return page(INDEX);
    if (req.method === "GET" && p === "/admin")
      return env.ADMIN_CODE ? page(ADMIN) : new Response("ADMIN_CODE مش متظبط", { status: 404 });

    if (p === "/api/admin") {
      if (!env.ADMIN_CODE || req.headers.get("x-admin-code") !== env.ADMIN_CODE) return json({ error: "كلمة السر غلط" }, 401);
      return json(await store.admin(t.now, t.day));
    }

    if (p === "/api/ping" && req.method === "POST") {
      if (env.ACCESS_CODE && req.headers.get("x-access-code") !== env.ACCESS_CODE) return json({ ok: false }, 401);
      const d = await req.json().catch(() => ({}));
      await store.ping(cleanName(d.name), t.now);
      return json({ ok: true });
    }

    if (p === "/api/ask" && req.method === "POST") {
      if (env.ACCESS_CODE && req.headers.get("x-access-code") !== env.ACCESS_CODE) return json({ error: "كلمة السر غلط" }, 401);
      // مفتاح أساسي + مفاتيح احتياطية (لازم من مشاريع جوجل مختلفة علشان الحد مختلف)
      const keys = [env.GEMINI_API_KEY, env.GEMINI_API_KEY_2, env.GEMINI_API_KEY_3].filter(Boolean);
      if (!keys.length) return json({ error: "السيرفر مش متظبط (GEMINI_API_KEY)" }, 500);

      const d = await req.json().catch(() => ({}));
      let msgs = (Array.isArray(d.messages) ? d.messages : []).filter(
        (m) => m && (m.role === "user" || m.role === "assistant") && String(m.content || "").trim()
      );
      const images = (Array.isArray(d.images) ? d.images : []).filter((i) => typeof i === "string").slice(0, 4);
      if (!msgs.length || msgs[msgs.length - 1].role !== "user") return json({ error: "اكتب السؤال الأول" }, 400);
      msgs = msgs.slice(-6);

      const fast = env.MODEL_FAST || "gemini-4-hydrogen";
      const smart = env.MODEL_SMART || "gemini-4-hydrogen";
      const model = d.smart || images.length ? smart : fast;
      const name = cleanName(d.name);
      const ip = req.headers.get("CF-Connecting-IP") || "?";
      const k = await sha(JSON.stringify([model, msgs.map((m) => [m.role, norm(m.content)])]));

      const b = await store.begin({
        k, name, ip, img: images.length > 0, day: t.day, hour: t.hour,
        perIp: num(env.PER_IP_HOUR, 300), cap: num(env.DAILY_CAP, 2000), perName: num(env.NAME_DAILY, 20),
      });
      if (b.hit) return json({ text: b.hit, cached: true });
      if (b.err) return json({ error: b.err }, 429);

      const contents = msgs.map((m, i) => {
        const parts = [{ text: String(m.content).slice(0, 6000) }];
        if (i === msgs.length - 1) for (const im of images) parts.push({ inline_data: { mime_type: "image/jpeg", data: im } });
        return { role: m.role === "user" ? "user" : "model", parts };
      });
      const gc = { maxOutputTokens: 16000 };
      if (model.startsWith("gemini-4")) gc.thinkingConfig = { thinkingLevel: "LOW" };

      const body = JSON.stringify({ systemInstruction: { parts: [{ text: SYS }] }, contents, generationConfig: gc });
      let r = null;
      for (const key of keys) {
        try {
          r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: "POST",
            headers: { "x-goog-api-key": key, "content-type": "application/json" },
            body,
            signal: AbortSignal.timeout(90000),
          });
        } catch {
          r = null;
          continue;
        }
        // لو المفتاح خلص حده أو بايظ أو الخدمة مشغولة، جرّب المفتاح اللي بعده
        if (r.ok || ![429, 403, 500, 502, 503, 504].includes(r.status)) break;
      }
      if (!r) return json({ error: "مشكلة في الاتصال، جرب تاني." }, 502);
      if (r.status === 429) return json({ error: "الحد المجاني للخدمة خلص مؤقتًا. جرب بعد دقيقة." }, 429);
      if (!r.ok) return json({ error: `خطأ من الخدمة (${r.status})` }, 502);

      let text = "";
      try {
        const j = await r.json();
        text = (j.candidates[0].content.parts || []).map((x) => x.text || "").join("").trim();
      } catch {}
      if (!text) return json({ error: "مفيش رد. جرب صياغة تانية." }, 502);

      await store.finish({
        k, v: text, name, ip, img: images.length > 0, day: t.day, hour: t.hour, now: t.now,
        q: String(msgs[msgs.length - 1].content).slice(0, 160),
      });
      return json({ text });
    }

    return new Response("Not found", { status: 404 });
  },
};
