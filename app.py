import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from collections import defaultdict, deque

from dotenv import load_dotenv
from flask import Flask, jsonify, render_template, request

load_dotenv()

app = Flask(__name__)
API_KEY = os.environ.get("GEMINI_API_KEY")  # free key from aistudio.google.com/apikey
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(BASE_DIR, "trips.db"))
RATE_LIMIT = int(os.environ.get("RATE_LIMIT_PER_HOUR", "10"))
_hits = defaultdict(deque)


# ---------- Helpers ----------
def rate_limited(key):
    """Very simple in-memory limiter: protects your free quota on a public site."""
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


def clamp_int(value, low, high, default):
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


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
        if "client_id" not in cols:
            db.execute("ALTER TABLE trips ADD COLUMN client_id TEXT DEFAULT 'anon'")


init_db()


# ---------- AI generation ----------
PROMPT = """You are a warm, expert travel planner. Create a complete, realistic trip plan.

Travelling from: __ORIGIN__
Destination: __DESTINATION__
Travellers: __TRAVELERS__
Total budget for the WHOLE group: __BUDGET__ __CURRENCY__ (this must cover getting there and back, stay, food, activities and local transport)
Number of days at the destination: __DAYS__
Ways of travelling to compare: __MODES__
Travel style / interests: __INTERESTS__

Respond with ONLY valid JSON (no markdown fences, no extra text) in exactly this shape:
{
  "title": "catchy short trip title",
  "summary": "2-3 warm sentences about the trip, mentioning who is travelling",
  "estimated_total": 0,
  "currency": "__CURRENCY__",
  "budget_note": "one friendly sentence: is the budget comfortable, tight or too low, and why",
  "origin": {"name": "", "lat": 0.0, "lng": 0.0},
  "destination_coords": {"lat": 0.0, "lng": 0.0},
  "getting_there": [
    {"mode": "Plane", "available": true, "recommended": false, "route": "e.g. City A -> City B, any change of transport", "duration": "e.g. 3h 30m", "cost_per_person": 0, "total_cost": 0, "tips": "short practical tip"}
  ],
  "budget_breakdown": {"travel": 0, "stay": 0, "food": 0, "activities": 0, "local_transport": 0, "misc": 0},
  "places": [
    {"name": "", "description": "", "approx_cost": "", "kid_friendly": true, "lat": 0.0, "lng": 0.0}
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
  "tips": ["tip 1", "tip 2"]
}

Rules:
- estimated_total and all budget numbers are plain numbers (no symbols) in __CURRENCY__. budget_breakdown values must add up to estimated_total, and estimated_total must not exceed the budget.
- If the origin is "not provided", return "getting_there": [] and "origin": null, and set budget_breakdown.travel to 0. Otherwise include one entry for each way of travelling to compare (set "available": false with a short reason in "tips" if it is not practical), exactly one entry with "recommended": true, realistic durations and prices for THIS origin and destination, and total_cost = the cost for ALL travellers, round trip.
- Price fares realistically for the group: children usually pay reduced fares and infants under 2 are often free or very cheap. Mention this in tips where relevant.
- If there are children or infants, keep the pace relaxed, include kid-friendly activities and mention child ticket prices. Set "kid_friendly" accurately for each place.
- Include 6-10 places and 5-8 restaurants. Use real, well-known, currently existing places.
- lat and lng must be accurate decimal coordinates for each real place, restaurant, the origin and the destination.
- The itinerary must have exactly __DAYS__ days with 3-5 activities each, ordered by time. Costs are for the whole group.
- Use the local style of the destination for names and costs."""


def extract_json(text):
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("The AI did not return a valid plan. Please try again.")
    return json.loads(text[start : end + 1])


def call_gemini(prompt):
    """Call the Gemini REST API with plain urllib (no extra packages needed)."""
    if not API_KEY:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to your .env file and restart.")
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent"
    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseMimeType": "application/json"},
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=110) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="ignore")
        if e.code == 429:
            raise RuntimeError("Free AI limit reached for now. Wait a minute (or until tomorrow) and try again.")
        raise RuntimeError(f"Gemini error {e.code}: {body[:300]}")
    cand = data["candidates"][0]
    if cand.get("finishReason") == "MAX_TOKENS":
        raise ValueError("The plan was too long. Try fewer days.")
    return "".join(p.get("text", "") for p in cand["content"]["parts"])


def describe_travelers(adults, children, infants, child_ages):
    parts = [f"{adults} adult{'s' if adults != 1 else ''}"]
    if children:
        ages = f" (ages: {child_ages})" if child_ages else ""
        parts.append(f"{children} child{'ren' if children != 1 else ''}{ages}")
    if infants:
        parts.append(f"{infants} infant{'s' if infants != 1 else ''} under 2")
    return ", ".join(parts)


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/generate", methods=["POST"])
def generate():
    ip = (request.headers.get("X-Forwarded-For", request.remote_addr) or "").split(",")[0].strip()
    if rate_limited(ip):
        return jsonify({"error": f"Limit reached ({RATE_LIMIT} trips per hour). Please try again later."}), 429

    body = request.get_json(force=True)
    destination = (body.get("destination") or "").strip()[:100]
    origin = (body.get("origin") or "").strip()[:120]
    currency = (body.get("currency") or "INR")[:5]
    interests = (body.get("interests") or "a balanced mix of sightseeing, food and culture")[:200]
    child_ages = (body.get("child_ages") or "").strip()[:60]

    adults = clamp_int(body.get("adults"), 1, 20, 2)
    children = clamp_int(body.get("children"), 0, 20, 0)
    infants = clamp_int(body.get("infants"), 0, 10, 0)
    days = clamp_int(body.get("days"), 1, 14, 3)

    modes = [m for m in (body.get("modes") or []) if m in ("Plane", "Train", "Road")]
    modes_text = ", ".join(modes) if modes else "Plane, Train and Road (car/bus/taxi)"

    try:
        budget = float(body.get("budget"))
    except (TypeError, ValueError):
        return jsonify({"error": "Please enter a valid budget."}), 400

    if not destination or budget <= 0:
        return jsonify({"error": "Destination and a budget above 0 are required."}), 400

    prompt = (
        PROMPT.replace("__ORIGIN__", origin or "not provided")
        .replace("__DESTINATION__", destination)
        .replace("__TRAVELERS__", describe_travelers(adults, children, infants, child_ages))
        .replace("__BUDGET__", f"{budget:g}")
        .replace("__CURRENCY__", currency)
        .replace("__DAYS__", str(days))
        .replace("__MODES__", modes_text)
        .replace("__INTERESTS__", interests)
    )

    try:
        text = call_gemini(prompt)
        trip = extract_json(text)
        trip.update(
            {
                "destination": destination,
                "budget": f"{budget:g}",
                "days": days,
                "adults": adults,
                "children": children,
                "infants": infants,
                "origin_name": origin,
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
                "adults": d.get("adults", 1),
                "children": d.get("children", 0),
                "infants": d.get("infants", 0),
                "origin_name": d.get("origin_name", ""),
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
