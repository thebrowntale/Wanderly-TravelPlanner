# 🧭 Wanderly: AI Travel Planner

Pick a destination, budget and vibe. AI generates places to visit, restaurants and a day-by-day itinerary.

**Features:** animated UI with dark mode, destination photo, budget breakdown chart, interactive map (Leaflet), edit any part of a trip, save/reopen/delete trips, download as PDF, "Surprise me".

**Stack:** Python, Flask, SQLite, Google Gemini API (free tier), vanilla JS

## Run locally
```bash
python -m venv venv
venv\Scripts\activate          # Mac/Linux: source venv/bin/activate
pip install -r requirements.txt
copy .env.example .env         # Mac/Linux: cp .env.example .env
# put your GEMINI_API_KEY in .env
python app.py
```
Open http://127.0.0.1:5000

## Deploy on Render
See render.yaml. Set the GEMINI_API_KEY environment variable in the Render dashboard.
