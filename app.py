import html
import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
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
HEAD = """You are a warm, expert travel planner. Create PART of a realistic trip plan.

Travelling from: __ORIGIN__
Destination: __DESTINATION__
Travellers: __TRAVELERS__
Total budget for the WHOLE group: __BUDGET__ __CURRENCY__ (this must cover getting there and back, stay, food, activities and local transport)
Number of days at the destination: __DAYS__
Ways of travelling to compare: __MODES__
Travel style / interests: __INTERESTS__

Respond with ONLY valid JSON (no markdown fences, no extra text) in exactly this shape:
"""

COMMON = """
- Price fares and tickets realistically for the group: children usually pay reduced fares and infants under 2 are often free or very cheap.
- If there are children or infants, keep the pace relaxed and mention child ticket prices where relevant.
- Use real, well-known, currently existing places. Keep it concise: every description, tip and note is ONE short sentence (under 20 words).
- Use the local style of the destination for names and costs."""

PART_A = """{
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
  "tips": ["tip 1", "tip 2"]
}

Rules:
- estimated_total and all budget numbers are plain numbers (no symbols) in __CURRENCY__. budget_breakdown values must add up to estimated_total, and estimated_total must not exceed the budget.
- If the origin is "not provided", return "getting_there": [] and "origin": null, and set budget_breakdown.travel to 0. Otherwise include one entry for each way of travelling to compare (set "available": false with a short reason in "tips" if it is not practical), exactly one entry with "recommended": true, realistic durations and prices for THIS origin and destination, and total_cost = the cost for ALL travellers, round trip.
- Give 4-6 useful travel tips.
- lat and lng must be accurate decimal coordinates for the origin and the destination."""

PART_B = """{
  "places": [
    {"name": "", "description": "", "approx_cost": "", "kid_friendly": true, "lat": 0.0, "lng": 0.0}
  ],
  "restaurants": [
    {"name": "", "cuisine": "", "price_range": "", "must_try": "", "lat": 0.0, "lng": 0.0}
  ]
}

Rules:
- Include 6-8 places (the most famous and loved ones) and 4-6 restaurants.
- Set "kid_friendly" accurately for each place.
- lat and lng must be accurate decimal coordinates for each real place and restaurant."""

PART_C = """{
  "itinerary": [
    {
      "day": 1,
      "theme": "",
      "activities": [{"time": "9:00 AM", "activity": "", "cost": ""}],
      "lunch": "",
      "dinner": ""
    }
  ]
}

Rules:
- The itinerary must have exactly __DAYS__ days with 3-4 activities each, ordered by time, built around the destination's most famous real attractions.
- Costs are for the whole group, as short text with the currency."""


def build_prompt(part, values):
    text = HEAD + part + COMMON
    for key, val in values.items():
        text = text.replace(key, val)
    return text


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
    for m in os.environ.get("GEMINI_FALLBACK_MODELS", "gemini-3.5-flash,gemini-3.6-flash").split(",")
    if m.strip()
]


def _thinking_config(model):
    # "Thinking" makes answers slower. This asks each model family for the least of it.
    if model.startswith(("gemini-3.7", "gemini-3.8")):
        return {"thinkingLevel": "low"}  # these cannot go lower
    if model.startswith("gemini-3"):
        return {"thinkingLevel": "minimal"}
    if model.startswith("gemini-2.5"):
        return {"thinkingBudget": 0}
    return None


def _gemini_once(model, prompt, use_thinking=True, deadline=None):
    """Ask one model. The answer is streamed, so a long answer no longer trips a timeout while words are arriving."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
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
    parts, finish = [], None
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            for raw in r:
                if deadline and time.time() > deadline:
                    raise GeminiError(504, "took too long to finish the answer")
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line.startswith("data:"):
                    continue
                chunk = json.loads(line[5:].strip())
                if "error" in chunk:
                    err = chunk["error"]
                    raise GeminiError(err.get("code", 500), str(err.get("message", err))[:200])
                cand = (chunk.get("candidates") or [{}])[0]
                for p in cand.get("content", {}).get("parts", []):
                    parts.append(p.get("text", ""))
                finish = cand.get("finishReason") or finish
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="ignore")
        if e.code == 400 and thinking and "think" in body.lower():
            return _gemini_once(model, prompt, use_thinking=False, deadline=deadline)  # model dislikes the setting
        raise GeminiError(e.code, body)
    except GeminiError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise GeminiError(504, f"no reply in time ({e})")
    if finish == "MAX_TOKENS":
        raise ValueError("The plan was too long. Try fewer days.")
    return "".join(parts)


def _short(e):
    msg = e.msg.replace("\n", " ")
    return f"{e.code} {' '.join(msg.split())[:90]}"


def call_gemini(prompt):
    """Call Gemini. Retries once, then falls back to other models if Google is busy or slow."""
    if not API_KEY:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to your environment variables and redeploy.")
    started = time.time()
    deadline = started + 105
    tried, last = [], None
    for model in [MODEL] + [m for m in FALLBACK_MODELS if m != MODEL]:
        for attempt in range(2):
            if deadline - time.time() < 25:
                break
            try:
                return _gemini_once(model, prompt, deadline=deadline)
            except GeminiError as e:
                last = e
                tried.append(f"{model}: {_short(e)}")
                if e.code in (500, 502, 503) and attempt == 0 and deadline - time.time() > 45:
                    time.sleep(2)  # one quick retry on the same model
                    continue
                break  # 404 (unknown model), 429 (limit), slow or still busy: try the next model
    detail = " | ".join(tried[-3:])
    if last and last.code == 429:
        raise RuntimeError("Free AI limit reached for now. Wait a minute (or until tomorrow) and try again.")
    if last and last.code in (500, 502, 503, 504):
        raise RuntimeError(f"Google's AI is busy or too slow right now. Please try again in a minute. [{detail}]")
    raise RuntimeError(f"Gemini error: {detail}" if last else "The AI did not respond. Please try again.")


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

    values = {
        "__ORIGIN__": origin or "not provided",
        "__DESTINATION__": destination,
        "__TRAVELERS__": describe_travelers(adults, children, infants, child_ages),
        "__BUDGET__": f"{budget:g}",
        "__CURRENCY__": currency,
        "__DAYS__": str(days),
        "__MODES__": modes_text,
        "__INTERESTS__": interests,
    }
    prompts = [build_prompt(p, values) for p in (PART_A, PART_B, PART_C)]

    result = {}

    def work():
        try:
            def one(p):
                return extract_json(call_gemini(p))

            with ThreadPoolExecutor(max_workers=3) as pool:  # three smaller requests at once = much faster
                parts = list(pool.map(one, prompts))
            trip = {}
            for p in parts:
                trip.update(p)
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
    """Open /api/health on your live site to check that everything is set up. Add ?test=1 to time each AI model."""
    models_test = None
    if request.args.get("test") and API_KEY:
        ip = (request.headers.get("X-Forwarded-For", request.remote_addr) or "").split(",")[0].strip()
        if rate_limited(ip):
            models_test = "rate limit reached, try again later"
        else:
            models_test = []
            for m in [MODEL] + [x for x in FALLBACK_MODELS if x != MODEL]:
                t0 = time.time()
                try:
                    _gemini_once(m, 'Return exactly this JSON: {"ok": true}', deadline=time.time() + 25)
                    models_test.append({"model": m, "ok": True, "seconds": round(time.time() - t0, 1)})
                except Exception as e:
                    err = _short(e) if isinstance(e, GeminiError) else str(e)[:120]
                    models_test.append({"model": m, "ok": False, "seconds": round(time.time() - t0, 1), "error": err})
    available = None
    if request.args.get("models") and API_KEY:
        try:
            rq = urllib.request.Request(
                "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
                headers={"x-goog-api-key": API_KEY},
            )
            with urllib.request.urlopen(rq, timeout=15) as r:
                items = json.loads(r.read().decode("utf-8")).get("models", [])
            available = sorted(
                m["name"].replace("models/", "")
                for m in items
                if "generateContent" in m.get("supportedGenerationMethods", []) and "flash" in m["name"]
            )
        except Exception as e:
            available = f"could not list models: {str(e)[:100]}"
    return jsonify(
        {
            "available_flash_models": available,
            "model_test": models_test,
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
