"""FruitLife AI backend: fruit identification and visual freshness (shelf life comes later)."""
import os
import time
from typing import Literal

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from google.genai import types
from pydantic import BaseModel

MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite")
MAX_FILES = 10
MAX_BYTES = 10 * 1024 * 1024
ALLOWED_TYPES = {"image/jpeg", "image/png", "image/webp"}
PROMPT = (
    "Does this photo show a real fruit? Any kind of fruit counts. If yes, set is_fruit to true "
    "and give its common English name (the main fruit if there are several). "
    "Otherwise set is_fruit to false and fruit to 'None'. "
    "Then judge the condition of that fruit from what is visible, allowing for its normal colour "
    "and natural marks such as the stem end. Set freshness to one of: "
    "Unripe (not yet ready to eat), "
    "Fresh (firm, clean skin, no damage; use this when ripeness cannot be told from colour), "
    "Ripe (fully coloured and ready to eat now), "
    "Overripe (soft-looking, many brown spots or wrinkles, eat immediately), "
    "Rotten (mould, decay or large dark soft patches), "
    "Cannot judge (photo too unclear, or not a fruit). "
    "Set reason to the visible signs behind your choice, in at most 15 words."
)


class Answer(BaseModel):
    is_fruit: bool
    fruit: str
    freshness: Literal["Unripe", "Fresh", "Ripe", "Overripe", "Rotten", "Cannot judge"]
    reason: str


app = FastAPI(title="FruitLife AI")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5500", "http://127.0.0.1:5500"],
    allow_methods=["POST"],
    allow_headers=["*"],
)


@app.post("/predict")
def predict(files: list[UploadFile] = File(..., alias="images")):
    if not os.getenv("GEMINI_API_KEY"):
        raise HTTPException(500, "GEMINI_API_KEY is not set on the server.")
    if len(files) > MAX_FILES:
        raise HTTPException(400, f"Send at most {MAX_FILES} images.")

    client = genai.Client()
    results = []
    for item in files:
        data = item.file.read(MAX_BYTES + 1)
        if item.content_type not in ALLOWED_TYPES or len(data) > MAX_BYTES:
            raise HTTPException(400, f"{item.filename}: use JPG, PNG or WEBP up to 10 MB.")
        for attempt in range(3):
            try:
                response = client.models.generate_content(
                    model=MODEL,
                    contents=[types.Part.from_bytes(data=data, mime_type=item.content_type), PROMPT],
                    config=types.GenerateContentConfig(
                        response_mime_type="application/json", response_schema=Answer
                    ),
                )
                answer = response.parsed
                break
            except Exception as error:
                # the Google library may use httpx or httpx2, so check by module name
                dropped = isinstance(error, OSError) or type(error).__module__.startswith(("httpx", "httpcore"))
                print(f"Gemini error (attempt {attempt + 1} of 3): {error}")
                if not dropped:
                    raise HTTPException(502, "Fruit identification failed. Check the server window.")
                if attempt == 2:
                    raise HTTPException(502, "Network problem. Check your internet and try again.")
                time.sleep(2)
        results.append({
            "filename": item.filename,
            "fruit": answer.fruit,
            "supported": answer.is_fruit,
            "freshness_status": answer.freshness if answer.is_fruit else None,
            "reason": answer.reason if answer.is_fruit else "",
        })
    return {"results": results}