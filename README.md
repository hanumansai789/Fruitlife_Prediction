\# FruitLife AI



Final-year project for fruit identification and shelf-life prediction.



\## Status

\- Done: fruit identification, rejection of non-fruit images

\- Pending: freshness and shelf-life prediction, accuracy testing



\## Run

1\. `pip install -r backend/requirements.txt`

2\. Create a `.env` file containing `GEMINI\_API\_KEY=your-key`

3\. `python -m uvicorn main:app --app-dir backend --env-file .env --port 8000`

4\. In a second terminal: `python -m http.server 5500`

5\. Open http://localhost:5500

