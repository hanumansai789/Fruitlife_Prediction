"""FruitLife AI backend: fruit identification only (shelf life comes later)."""
import os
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
    "Otherwise set is_fruit to false and fruit to 'None'."
)


class Answer(BaseModel):
    is_fruit: bool
    fruit: str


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
        try:
            response = client.models.generate_content(
                model=MODEL,
                contents=[types.Part.from_bytes(data=data, mime_type=item.content_type), PROMPT],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json", response_schema=Answer
                ),
            )
            answer = response.parsed
        except Exception as error:
            print(f"Gemini error: {error}")
            raise HTTPException(502, "Fruit identification failed. Check the server window.")
        results.append({"filename": item.filename, "fruit": answer.fruit, "supported": answer.is_fruit})
    return {"results": results}
