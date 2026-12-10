import os, time, json, hashlib, sqlite3, threading, requests
from collections import defaultdict, deque
from flask import Flask, request, jsonify, send_from_directory

app = Flask(__name__, static_folder=".", static_url_path="")

KEY = os.environ.get("GEMINI_API_KEY", "")
MODEL_FAST = os.environ.get("MODEL_FAST", "gemini-4-hydrogen")
MODEL_SMART = os.environ.get("MODEL_SMART", "gemini-4-hydrogen")
ACCESS_CODE = os.environ.get("ACCESS_CODE", "")             # اختياري: كلمة سر للمستخدمين
ADMIN_CODE = os.environ.get("ADMIN_CODE", "")               # كلمة سر صفحة المتابعة /admin
PER_IP_HOUR = int(os.environ.get("PER_IP_HOUR", "300"))     # حد لكل شبكة في الساعة (فصل كامل ممكن يبقى على نفس الواي فاي)
NAME_DAILY = int(os.environ.get("NAME_DAILY", "20"))        # عدد الأسئلة الجديدة لكل اسم في اليوم
DB_PATH = os.environ.get("DB_PATH", "cache.db")
DAILY_CAP = int(os.environ.get("DAILY_CAP", "2000"))         # حد كلي في اليوم لحماية الحد المجاني

SYS = ("أنت مدرس برمجة خبير ومتخصص في جافا سكربت. جاوب بنفس لغة السؤال. "
       "لو السؤال اختيار من متعدد: احسب ناتج كل كود بدقة، واكتب في أول سطر "
       "\"**الإجابة: رقم/حرف الاختيار**\" ثم سطرين يشرحوا السبب. "
       "اكتب الكود داخل code blocks. لو الصورة أو الاختيارات ناقصة قل ذلك صراحة.")

hits = defaultdict(deque)
day = {"d": time.strftime("%Y-%m-%d"), "n": 0}
name_day = {}              # name -> [التاريخ, العدد]

# ذاكرة الإجابات: نفس السؤال بالظبط بيتحل مرة واحدة بس لكل الطلاب
_db = sqlite3.connect(DB_PATH, check_same_thread=False)
_db.execute("CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT, ts REAL)")
_lock = threading.Lock()


def cache_get(k):
    with _lock:
        r = _db.execute("SELECT v FROM cache WHERE k=?", (k,)).fetchone()
    return r[0] if r else None


def cache_put(k, v):
    with _lock:
        _db.execute("INSERT OR REPLACE INTO cache VALUES (?,?,?)", (k, v, time.time()))
        _db.commit()


def norm(t):
    return " ".join(str(t).split()).lower()
users = {}                 # name -> {"seen": ts, "n": عدد الأسئلة}
log = deque(maxlen=300)    # آخر الأسئلة


def clean_name(v):
    n = " ".join(str(v or "").split())[:30]
    return n or "بدون اسم"


def touch(name, asked=False):
    u = users.setdefault(name, {"seen": 0, "n": 0})
    u["seen"] = time.time()
    if asked:
        u["n"] += 1


def ip():
    return (request.headers.get("X-Forwarded-For", request.remote_addr or "") or "").split(",")[0].strip()


@app.after_request
def cors(resp):
    if request.path.startswith("/api/"):
        resp.headers["Access-Control-Allow-Origin"] = "*"
        resp.headers["Access-Control-Allow-Headers"] = "content-type, x-access-code, x-admin-code"
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return resp


@app.get("/")
def index():
    return send_from_directory(".", "index.html")


@app.post("/api/ping")
def ping():
    if ACCESS_CODE and request.headers.get("x-access-code") != ACCESS_CODE:
        return jsonify(ok=False), 401
    data = request.get_json(silent=True) or {}
    touch(clean_name(data.get("name")))
    return jsonify(ok=True)


@app.get("/admin")
def admin_page():
    if not ADMIN_CODE:
        return "ADMIN_CODE مش متظبط", 404
    return send_from_directory(".", "admin.html")


@app.get("/api/admin")
def admin_data():
    if not ADMIN_CODE or request.headers.get("x-admin-code") != ADMIN_CODE:
        return jsonify(error="كلمة السر غلط"), 401
    now = time.time()
    rows = sorted(({"name": k, "ago": int(now - v["seen"]), "n": v["n"]} for k, v in users.items()), key=lambda r: r["ago"])
    return jsonify(online=[r for r in rows if r["ago"] <= 75], users=rows, log=list(log)[-100:][::-1], today=day["n"])


@app.post("/api/ask")
def ask():
    if ACCESS_CODE and request.headers.get("x-access-code") != ACCESS_CODE:
        return jsonify(error="كلمة السر غلط"), 401
    if not KEY:
        return jsonify(error="السيرفر مش متظبط (GEMINI_API_KEY)"), 500

    data = request.get_json(silent=True) or {}
    msgs = [m for m in data.get("messages", []) if m.get("role") in ("user", "assistant") and str(m.get("content", "")).strip()]
    images = [i for i in data.get("images", []) if isinstance(i, str)][:4]
    if not msgs or msgs[-1]["role"] != "user":
        return jsonify(error="اكتب السؤال الأول"), 400
    msgs = msgs[-6:]
    model = MODEL_SMART if (data.get("smart") or images) else MODEL_FAST

    ck = hashlib.sha1(json.dumps([model, [(m["role"], norm(m["content"])) for m in msgs]], ensure_ascii=False).encode()).hexdigest()
    if not images:
        hit = cache_get(ck)
        if hit:
            return jsonify(text=hit, cached=True)   # من الذاكرة: بدون استهلاك ولا عدّ

    now = time.time()
    q = hits[ip()]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= PER_IP_HOUR:
        return jsonify(error="وصلت للحد في الساعة دي. جرب بعد شوية."), 429
    today = time.strftime("%Y-%m-%d")
    if day["d"] != today:
        day.update(d=today, n=0)
    if day["n"] >= DAILY_CAP:
        return jsonify(error="الحد اليومي خلص. جرب بكرة."), 429
    name = clean_name(data.get("name"))
    nd = name_day.get(name)
    if not nd or nd[0] != today:
        nd = name_day[name] = [today, 0]
    if nd[1] >= NAME_DAILY:
        return jsonify(error=f"خلصت أسئلتك الجديدة النهاردة ({NAME_DAILY}). الأسئلة المتكررة لسه شغالة. جرب بكرة."), 429

    contents = []
    for i, m in enumerate(msgs):
        parts = [{"text": str(m["content"])[:6000]}]
        if i == len(msgs) - 1:
            parts += [{"inline_data": {"mime_type": "image/jpeg", "data": b}} for b in images]
        contents.append({"role": "user" if m["role"] == "user" else "model", "parts": parts})

    gc = {"maxOutputTokens": 16000}
    if model.startswith("gemini-4"):
        gc["thinkingConfig"] = {"thinkingLevel": "LOW"}   # أسرع بكتير من الافتراضي HIGH
    try:
        r = requests.post(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            headers={"x-goog-api-key": KEY, "content-type": "application/json"},
            json={"systemInstruction": {"parts": [{"text": SYS}]}, "contents": contents,
                  "generationConfig": gc},
            timeout=90,
        )
    except requests.RequestException:
        return jsonify(error="مشكلة في الاتصال، جرب تاني."), 502
    if r.status_code == 429:
        return jsonify(error="الحد المجاني للخدمة خلص مؤقتًا. جرب بعد دقيقة."), 429
    if r.status_code != 200:
        return jsonify(error=f"خطأ من الخدمة ({r.status_code})"), 502

    try:
        text = "".join(p.get("text", "") for p in r.json()["candidates"][0]["content"]["parts"]).strip()
    except Exception:
        text = ""
    if not text:
        return jsonify(error="مفيش رد. جرب صياغة تانية."), 502

    name = clean_name(data.get("name"))
    touch(name, asked=True)
    log.append({"t": int(now), "name": name, "q": str(msgs[-1]["content"])[:160], "img": bool(images)})
    q.append(now)
    day["n"] += 1
    nd[1] += 1
    if not images:
        cache_put(ck, text)
    return jsonify(text=text)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
