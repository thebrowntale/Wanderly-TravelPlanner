import json
import os
import re
import sqlite3
import time
import urllib.error
import urllib.request
from collections import defaultdict, deque

from dotenv import load_dotenv
import traceback

from flask import Flask, abort, jsonify, render_template, request, send_from_directory
from jinja2 import ChoiceLoader, FileSystemLoader
from werkzeug.exceptions import HTTPException

load_dotenv()

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=None)

# Works with the normal layout (templates/ and static/ folders) AND with a flat repo where
# every file sits in one folder, which is what happens when files are drag-uploaded to GitHub.
app.jinja_loader = ChoiceLoader([FileSystemLoader(os.path.join(BASE_DIR, "templates")), FileSystemLoader(BASE_DIR)])
STATIC_EXT = {".js", ".css", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".woff2"}


@app.route("/static/<path:filename>")
def static(filename):
    folder = os.path.join(BASE_DIR, "static")
    if os.path.isfile(os.path.join(folder, filename)):
        return send_from_directory(folder, filename)
    flat = os.path.basename(filename)  # flat repo: img/world.svg is stored as world.svg
    if os.path.splitext(flat)[1].lower() in STATIC_EXT and os.path.isfile(os.path.join(BASE_DIR, flat)):
        return send_from_directory(BASE_DIR, flat)
    abort(404)
API_KEY = os.environ.get("GEMINI_API_KEY")  # free key from aistudio.google.com/apikey
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# Serverless hosts (Vercel) only allow writing to /tmp, so saved trips live there and can reset.
_default_db = "/tmp/trips.db" if os.environ.get("VERCEL") else os.path.join(BASE_DIR, "trips.db")
DB_PATH = os.environ.get("DB_PATH", _default_db)
RATE_LIMIT = int(os.environ.get("RATE_LIMIT_PER_HOUR", "10"))
_hits = defaultdict(deque)


# ---------- Helpers ----------
def rate_limited(key):
    """Very simple in-memory limiter: protects your API credits on a public site."""
    now = time.time()
    q = _hits[key]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= RATE_LIMIT:
        return True
    q.append(now)
    return False


def client_id():
    # Each browser sends its own random ID, so visitors only see their own trips.
    return (request.headers.get("X-Client-Id") or "anon")[:64]


# ---------- Database (SQLite) ----------
def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with get_db() as db:
        db.execute(
            """CREATE TABLE IF NOT EXISTS trips (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                destination TEXT NOT NULL,
                budget TEXT NOT NULL,
                days INTEGER NOT NULL,
                data TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )"""
        )
        cols = [r["name"] for r in db.execute("PRAGMA table_info(trips)").fetchall()]
        if "client_id" not in cols:  # upgrade from the first version
            db.execute("ALTER TABLE trips ADD COLUMN client_id TEXT DEFAULT 'anon'")


try:
    init_db()
except sqlite3.OperationalError:
    # Read-only host (e.g. Vercel): keep the app alive and store trips in the temp folder
    DB_PATH = "/tmp/trips.db"
    init_db()


# ---------- AI generation ----------
PROMPT = """You are an expert travel planner. Create a complete, realistic trip plan.

Starting point (where the travellers live now): __ORIGIN__
Destination: __DESTINATION__
Travelling group: __GROUP__
Total budget for the WHOLE group: __BUDGET__ __CURRENCY__
Number of days at the destination: __DAYS__
Travel dates: __DATES__
Preferred way to get there: __MODE__
Travel style / interests: __INTERESTS__

Respond with ONLY valid JSON (no markdown fences, no extra text) in exactly this shape:
{
  "title": "catchy short trip title",
  "summary": "2-3 sentence overview, written warmly like a friend would",
  "estimated_total": 0,
  "currency": "__CURRENCY__",
  "budget_breakdown": {"stay": 0, "food": 0, "transport": 0, "activities": 0, "misc": 0},
  "getting_there": {
    "origin_lat": 0.0, "origin_lng": 0.0, "dest_lat": 0.0, "dest_lng": 0.0,
    "distance_km": 0,
    "recommended": "flight",
    "options": [
      {"mode": "flight", "route": "", "duration": "", "cost_per_adult": 0, "cost_per_child": 0, "notes": ""}
    ]
  },
  "places": [
    {"name": "", "description": "", "approx_cost": "", "lat": 0.0, "lng": 0.0}
  ],
  "restaurants": [
    {"name": "", "cuisine": "", "price_range": "", "must_try": "", "lat": 0.0, "lng": 0.0}
  ],
  "itinerary": [
    {
      "day": 1,
      "theme": "",
      "activities": [{"time": "9:00 AM", "activity": "", "cost": ""}],
      "lunch": "",
      "dinner": ""
    }
  ],
  "tips": ["tip 1", "tip 2"],
  "family_tips": ["tip for travelling with this exact group"]
}

Rules:
- estimated_total and every budget_breakdown value are plain numbers (no symbols), and the total must not exceed the budget.
- budget_breakdown values should add up to estimated_total, and must cover the whole group (adults and children; infants travel almost free).
- "transport" in the breakdown must include the round trip from the starting point using the recommended mode, plus local transport.
- Include 6-10 places and 5-8 restaurants. Use real, well-known, currently existing places.
- lat and lng must be accurate decimal coordinates for each real place or restaurant.
- The itinerary must have exactly __DAYS__ days with 3-5 activities each, ordered by time.
- Mention realistic costs in the local style of the destination.
- Fit the plan to the group: if there are children or infants, favour kid-friendly places, avoid late nights and long walking days, and build in rest time. If it is adults only, ignore this.
- "getting_there": if no starting point was given, set it to null. Otherwise give accurate coordinates for the starting point and the destination, the road/air distance in km, and list ONLY the realistic ways to travel between them, from these modes: "flight", "train", "bus", "road" (road = own car or a hired cab). Give 1 to 4 options. If the preferred way is not "Any", it must be the "recommended" mode whenever it is realistic; otherwise pick the best value.
- For each option: "route" says exactly how to go (nearest airport or station on each side, direct or with a change, which highway); "duration" is door-to-door style, e.g. "2h 15m flight" or "9h by overnight train"; cost_per_adult and cost_per_child are plain round-trip numbers per person in __CURRENCY__ (children are ages 2-12; for "road" divide fuel, tolls and cab or car costs across the group, so adult and child values are equal); "notes" is one short practical tip.
- "family_tips": 2-4 short tips specific to this group (kids, infants, seniors, or a couple's trip). Use an empty list if they add nothing."""


def extract_json(text):
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("The AI did not return a valid plan. Please try again.")
    return json.loads(text[start : end + 1])


FALLBACK_MODELS = [m.strip() for m in os.environ.get("GEMINI_FALLBACK_MODELS", "gemini-2.5-flash,gemini-2.5-flash-lite").split(",") if m.strip()]
BUSY_CODES = {500, 502, 503, 504}


def call_gemini(prompt):
    """Call the Gemini REST API. Retries when Google is busy (503) and falls back to other models."""
    if not API_KEY:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to your .env file and restart.")
    payload = json.dumps(
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json"},
        }
    ).encode("utf-8")

    deadline = time.time() + 55  # stay inside Vercel's 60s function limit
    models = [MODEL] + [m for m in FALLBACK_MODELS if m != MODEL]
    busy = rate_hit = False

    for model in models:
        for attempt in range(2):
            remaining = deadline - time.time()
            if remaining < 8:
                break
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            req = urllib.request.Request(
                url,
                data=payload,
                headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=min(remaining, 50)) as r:
                    data = json.loads(r.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", errors="ignore")
                if e.code in BUSY_CODES:
                    busy = True
                    time.sleep(1.5)  # brief pause, then retry / next model
                    continue
                if e.code == 429:
                    rate_hit = True
                    break  # this model's free quota is used up: try the next model
                if e.code == 404:
                    break  # unknown model name: try the next one
                raise RuntimeError(f"Gemini error {e.code}: {body[:300]}")
            except (TimeoutError, urllib.error.URLError):
                busy = True
                break
            cand = data["candidates"][0]
            if cand.get("finishReason") == "MAX_TOKENS":
                raise ValueError("The plan was too long. Try fewer days.")
            return "".join(p.get("text", "") for p in cand["content"]["parts"])

    if busy:
        raise RuntimeError("Google's AI is very busy right now. Please press the button again in a minute.")
    if rate_hit:
        raise RuntimeError("Free AI limit reached for now. Wait a minute (or until tomorrow) and try again.")
    raise RuntimeError("Could not reach the AI service. Please try again.")


@app.errorhandler(Exception)
def on_error(e):
    """Show the real problem in the app (and in the host's logs) instead of a blank 500 page."""
    if isinstance(e, HTTPException):
        return e
    traceback.print_exc()
    if request.path.startswith("/api/"):
        return jsonify({"error": f"Server error: {type(e).__name__}: {str(e)[:200]}"}), 500
    return f"Server error: {type(e).__name__}: {str(e)[:300]}", 500


@app.route("/api/health")
def health():
    """Open /api/health in your browser to check the setup (never shows the key itself)."""
    info = {"gemini_key_set": bool(API_KEY), "model": MODEL, "fallbacks": FALLBACK_MODELS, "db_path": DB_PATH}
    try:
        with get_db() as db:
            db.execute("SELECT COUNT(*) FROM trips").fetchone()
        info["db"] = "ok"
    except Exception as e:
        info["db"] = f"{type(e).__name__}: {e}"
    return jsonify(info)


@app.route("/")
def index():
    return render_template("index.html")


def clean(text, limit):
    """Collapse whitespace and cut length, so user text can't break the prompt layout."""
    return re.sub(r"\s+", " ", str(text or "")).strip()[:limit]


def to_int(value, default, lo, hi):
    try:
        return max(lo, min(hi, int(value)))
    except (TypeError, ValueError):
        return default


MODES = {"any": "Any (pick the best value)", "flight": "Flight", "train": "Train", "road": "Road (own car, cab or bus)"}


@app.route("/api/generate", methods=["POST"])
def generate():
    ip = (request.headers.get("X-Forwarded-For", request.remote_addr) or "").split(",")[0].strip()
    if rate_limited(ip):
        return jsonify({"error": f"Limit reached ({RATE_LIMIT} trips per hour). Please try again later."}), 429

    body = request.get_json(force=True)
    destination = clean(body.get("destination"), 100)
    origin = clean(body.get("origin"), 120)
    currency = clean(body.get("currency") or "INR", 5)
    interests = clean(body.get("interests"), 200) or "a balanced mix of sightseeing, food and culture"
    mode = body.get("mode") if body.get("mode") in MODES else "any"

    adults = to_int(body.get("adults"), 2, 1, 20)
    children = to_int(body.get("children"), 0, 0, 20)
    infants = to_int(body.get("infants"), 0, 0, 10)

    start_date = clean(body.get("start_date"), 10)
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", start_date):
        start_date = ""

    try:
        budget = float(body.get("budget"))
        days = int(body.get("days") or 3)
    except (TypeError, ValueError):
        return jsonify({"error": "Please enter a valid budget and number of days."}), 400

    days = max(1, min(days, 14))
    if not destination or budget <= 0:
        return jsonify({"error": "Destination and a budget above 0 are required."}), 400

    # Exact starting coordinates (from the browser's location button), if any
    origin_prompt = origin or "not given"
    try:
        olat, olng = float(body.get("origin_lat")), float(body.get("origin_lng"))
        if origin and -90 <= olat <= 90 and -180 <= olng <= 180:
            origin_prompt += f" (coordinates {olat:.4f}, {olng:.4f})"
    except (TypeError, ValueError):
        pass

    parts = [f"{adults} adult{'s' if adults != 1 else ''}"]
    if children:
        parts.append(f"{children} child{'ren' if children != 1 else ''} (ages 2-12)")
    if infants:
        parts.append(f"{infants} infant{'s' if infants != 1 else ''} (under 2)")
    group = ", ".join(parts)

    dates = f"leaving on {start_date}, so suggest what suits that season" if start_date else "flexible"

    prompt = (
        PROMPT.replace("__ORIGIN__", origin_prompt)
        .replace("__DESTINATION__", destination)
        .replace("__GROUP__", group)
        .replace("__BUDGET__", f"{budget:g}")
        .replace("__CURRENCY__", currency)
        .replace("__DAYS__", str(days))
        .replace("__DATES__", dates)
        .replace("__MODE__", MODES[mode])
        .replace("__INTERESTS__", interests)
    )

    try:
        text = call_gemini(prompt)
        trip = extract_json(text)
        if not isinstance(trip.get("getting_there"), dict) or not origin:
            trip["getting_there"] = None
        trip.update(
            {
                "destination": destination,
                "origin": origin,
                "budget": f"{budget:g}",
                "days": days,
                "mode": mode,
                "start_date": start_date,
                "travellers": {"adults": adults, "children": children, "infants": infants},
            }
        )
        return jsonify(trip)
    except Exception as e:
        return jsonify({"error": f"Could not generate trip: {e}"}), 500


# ---------- Saved trips (private per browser) ----------
@app.route("/api/trips", methods=["GET"])
def list_trips():
    with get_db() as db:
        rows = db.execute(
            "SELECT id, destination, budget, days, created_at, data FROM trips "
            "WHERE client_id = ? ORDER BY id DESC",
            (client_id(),),
        ).fetchall()
    out = []
    for r in rows:
        d = json.loads(r["data"])
        out.append(
            {
                "id": r["id"],
                "destination": r["destination"],
                "budget": r["budget"],
                "days": r["days"],
                "title": d.get("title", ""),
                "currency": d.get("currency", ""),
                "image": d.get("image", ""),
                "origin": d.get("origin", ""),
                "travellers": d.get("travellers"),
                "created_at": r["created_at"],
            }
        )
    return jsonify(out)


@app.route("/api/trips", methods=["POST"])
def save_trip():
    trip = request.get_json(force=True)
    trip.pop("id", None)
    with get_db() as db:
        cur = db.execute(
            "INSERT INTO trips (destination, budget, days, data, client_id) VALUES (?, ?, ?, ?, ?)",
            (
                trip.get("destination", "Unknown"),
                str(trip.get("budget", "")),
                int(trip.get("days", 0)),
                json.dumps(trip),
                client_id(),
            ),
        )
    return jsonify({"id": cur.lastrowid})


@app.route("/api/trips/<int:trip_id>", methods=["GET"])
def get_trip(trip_id):
    with get_db() as db:
        row = db.execute(
            "SELECT data FROM trips WHERE id = ? AND client_id = ?", (trip_id, client_id())
        ).fetchone()
    if not row:
        return jsonify({"error": "Trip not found"}), 404
    data = json.loads(row["data"])
    data["id"] = trip_id
    return jsonify(data)


@app.route("/api/trips/<int:trip_id>", methods=["PUT"])
def update_trip(trip_id):
    trip = request.get_json(force=True)
    trip.pop("id", None)
    with get_db() as db:
        cur = db.execute(
            "UPDATE trips SET destination = ?, budget = ?, days = ?, data = ? "
            "WHERE id = ? AND client_id = ?",
            (
                trip.get("destination", "Unknown"),
                str(trip.get("budget", "")),
                int(trip.get("days", 0)),
                json.dumps(trip),
                trip_id,
                client_id(),
            ),
        )
    if cur.rowcount == 0:
        return jsonify({"error": "Trip not found"}), 404
    return jsonify({"ok": True})


@app.route("/api/trips/<int:trip_id>", methods=["DELETE"])
def delete_trip(trip_id):
    with get_db() as db:
        db.execute("DELETE FROM trips WHERE id = ? AND client_id = ?", (trip_id, client_id()))
    return jsonify({"ok": True})


if __name__ == "__main__":
    app.run(debug=True)
