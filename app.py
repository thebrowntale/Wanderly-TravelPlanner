import html
import json
import os
import threading
import time
import urllib.error
import urllib.request
from collections import defaultdict, deque

from dotenv import load_dotenv
from page import HTML
from werkzeug.exceptions import HTTPException
from flask import Flask, Response, jsonify, request, stream_with_context

load_dotenv()

app = Flask(__name__)

API_KEY = os.environ.get("GEMINI_API_KEY")  # free key from aistudio.google.com/apikey
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")
RATE_LIMIT = int(os.environ.get("RATE_LIMIT_PER_HOUR", "10"))
_hits = defaultdict(deque)


# ---------- Helpers ----------
def rate_limited(key):
    """Simple in-memory limiter (best effort: each serverless instance keeps its own count)."""
    now = time.time()
    q = _hits[key]
    while q and now - q[0] > 3600:
        q.popleft()
    if len(q) >= RATE_LIMIT:
        return True
    q.append(now)
    return False


def clamp_int(value, low, high, default):
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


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
- Include 6-8 places and 4-6 restaurants. Use real, well-known, currently existing places.
- lat and lng must be accurate decimal coordinates for each real place, restaurant, the origin and the destination.
- The itinerary must have exactly __DAYS__ days with 3-4 activities each, ordered by time. Costs are for the whole group.
- Keep it concise: every description, tip and note is ONE short sentence (under 20 words).
- Use the local style of the destination for names and costs."""


def extract_json(text):
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("The AI did not return a valid plan. Please try again.")
    return json.loads(text[start : end + 1])


class GeminiError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code, self.msg = code, msg


# If the main model is busy (503), the app quietly tries these next. Override with GEMINI_FALLBACK_MODELS.
FALLBACK_MODELS = [
    m.strip()
    for m in os.environ.get("GEMINI_FALLBACK_MODELS", "gemini-3.5-flash,gemini-2.5-flash-lite,gemini-2.5-flash").split(",")
    if m.strip()
]


def _thinking_config(model):
    # "Thinking" makes answers slower. This asks each model family for the least of it.
    if model.startswith("gemini-3"):
        return {"thinkingLevel": "minimal"}
    if model.startswith("gemini-2.5"):
        return {"thinkingBudget": 0}
    return None


def _gemini_once(model, prompt, use_thinking=True):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    config = {"responseMimeType": "application/json"}
    thinking = _thinking_config(model) if use_thinking else None
    if thinking:
        config["thinkingConfig"] = thinking
    payload = {"contents": [{"parts": [{"text": prompt}]}], "generationConfig": config}
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": API_KEY},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="ignore")
        if e.code == 400 and thinking and "think" in body.lower():
            return _gemini_once(model, prompt, use_thinking=False)  # this model dislikes the setting
        raise GeminiError(e.code, body)
    except (urllib.error.URLError, TimeoutError) as e:
        raise GeminiError(503, str(e))
    cand = data["candidates"][0]
    if cand.get("finishReason") == "MAX_TOKENS":
        raise ValueError("The plan was too long. Try fewer days.")
    return "".join(p.get("text", "") for p in cand["content"]["parts"])


def call_gemini(prompt):
    """Call Gemini with plain urllib. Retries once, then falls back to other models if Google is busy."""
    if not API_KEY:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to your environment variables and redeploy.")
    started, last = time.time(), None
    for model in [MODEL] + [m for m in FALLBACK_MODELS if m != MODEL]:
        for attempt in range(2):
            if time.time() - started > 100:
                break
            try:
                return _gemini_once(model, prompt)
            except GeminiError as e:
                last = e
                if e.code in (500, 502, 503, 504) and attempt == 0:
                    time.sleep(2)  # one quick retry on the same model
                    continue
                break  # 404 (unknown model), 429 (limit) or still busy: try the next model
    if last and last.code == 429:
        raise RuntimeError("Free AI limit reached for now. Wait a minute (or until tomorrow) and try again.")
    if last and last.code in (500, 502, 503, 504):
        raise RuntimeError("Google's AI is very busy right now. Please try again in a minute.")
    raise RuntimeError(f"Gemini error {last.code}: {last.msg[:200]}" if last else "The AI did not respond. Please try again.")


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
    return Response(HTML, mimetype="text/html")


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

    result = {}

    def work():
        try:
            trip = extract_json(call_gemini(prompt))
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
            result["data"] = trip
        except Exception as e:
            result["data"] = {"error": f"Could not generate trip: {e}"}

    worker = threading.Thread(target=work, daemon=True)
    worker.start()

    def stream():
        # Send a space every few seconds so networks and proxies don't drop the connection
        # while the AI is thinking. Leading whitespace is ignored when the browser reads the JSON.
        while worker.is_alive():
            yield " "
            worker.join(timeout=4)
        yield json.dumps(result.get("data") or {"error": "Something went wrong. Please try again."})

    return Response(
        stream_with_context(stream()),
        mimetype="application/json",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@app.route("/api/health")
def health():
    """Open /api/health on your live site to check that everything is set up."""
    return jsonify(
        {
            "ok": True,
            "api_key_set": bool(API_KEY),
            "model": MODEL,
            "fallbacks": FALLBACK_MODELS,
            "page_loaded": len(HTML) > 1000,
        }
    )


@app.errorhandler(Exception)
def on_error(e):
    if isinstance(e, HTTPException):
        return e
    app.logger.exception("Unhandled error")
    msg = f"Server error ({type(e).__name__}): {str(e)[:200]}"
    if request.path.startswith("/api/"):
        return jsonify({"error": msg}), 500
    return f"<h2>Something went wrong</h2><p>{html.escape(msg)}</p>", 500


if __name__ == "__main__":
    app.run(debug=True)
