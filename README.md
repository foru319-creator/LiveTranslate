# LiveTranslate

אפליקציית תרגום חי לאנדרואיד: לוכדת שמע פנימי מהמכשיר (למשל מסרטון),
מזרימה אותו לבקאנד, ומציגה כתוביות מתורגמות בחלון צף מעל האפליקציה
המתנגנת. שפת המקור מזוהה אוטומטית; שפת היעד ברירת מחדל עברית.

## מבנה

- `src/` — ממשק React + Vite, נארז לאנדרואיד עם Capacitor.
- `android/` — קוד Android מקורי ב־Java: לכידת שמע (`AudioCaptureService`),
  חלון צף (`OverlayService`), חיבור WebSocket לבקאנד
  (`CloudTranscriptionClient`), ותרגום ML Kit על המכשיר כגיבוי.
- `backend/` — שרת Node ל־Cloud Run. מקבל שמע PCM ב־WebSocket, מזרים
  ל־Google Cloud Speech-to-Text V2 (Chirp 3, זיהוי שפה אוטומטי), ומתרגם
  בשתי שכבות:
  - **Partials** (תמלול חלקי) — תרגום מהיר עם Cloud Translation v2,
    כדי שהכתובית תופיע מיד.
  - **Finals** (משפט סגור) — תרגום עם מודל שפה (Gemini דרך Vertex AI)
    שמקבל את המשפטים הקודמים כהקשר ואת מין הדובר/ת, לטיפול נכון
    בזכר/נקבה, בסלנג וברגיסטר. אם המודל נכשל או מתעכב — נפילה חזרה
    ל־Cloud Translation v2, בלי לאבד כתובית.

## פריסת הבקאנד (Cloud Run)

הבקאנד רץ הכי טוב קרוב למשתמשים ול־Speech-to-Text: פריסה ב־
`europe-west1` ו־`SPEECH_LOCATION=eu` (ברירת המחדל בקוד).

```bash
cd backend
gcloud run deploy livetranslate-backend \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --set-env-vars GOOGLE_CLOUD_PROJECT=<PROJECT_ID>,SPEECH_LOCATION=eu
```

`--allow-unauthenticated` נדרש כי האפליקציה מתחברת ישירות; האימות נעשה
בתוך השרת עם Firebase ID token בכל חיבור WebSocket.

אחרי פריסה לאזור חדש, כתובת ה־`run.app` משתנה — יש לעדכן את
`TRANSCRIPTION_WEBSOCKET_BASE_URL` ב־
`android/app/src/main/java/com/etilevi/livetranslate/BackendConfig.java`
ולבנות APK מחדש.

### הרשאות ו־APIs בפרויקט GCP

חשבון השירות של Cloud Run צריך:

- Speech-to-Text: `roles/speech.client` (או הרשאה מקבילה), ו־
  Speech-to-Text API מופעל.
- Cloud Translation: `roles/cloudtranslate.user`, ו־Cloud Translation
  API מופעל.
- Vertex AI (לתרגום finals עם Gemini): הפעלת **Vertex AI API**
  (`aiplatform.googleapis.com`) ו־`roles/aiplatform.user` לחשבון השירות.

```bash
gcloud services enable aiplatform.googleapis.com speech.googleapis.com translate.googleapis.com
```

אין מפתחות בקוד: על Cloud Run האימות נלקח מחשבון השירות המצורף.

### משתני סביבה עיקריים (בקאנד)

| משתנה | ברירת מחדל | תיאור |
|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | `livetranslate-508621` | פרויקט GCP |
| `SPEECH_LOCATION` | `eu` | מיקום Speech-to-Text (`us`/`eu`) |
| `SPEECH_MODEL` | `chirp_3` | מודל תמלול |
| `TARGET_LANGUAGE` | `he` | שפת יעד ברירת מחדל |
| `TRANSLATION_PARTIAL_DEBOUNCE_MS` | `150` | המתנה לפני תרגום partial |
| `LLM_TRANSLATION_ENABLED` | `true` | `false` מכבה את שכבת ה־LLM |
| `GEMINI_MODEL` | `gemini-2.5-flash` | מודל Vertex AI לתרגום finals |
| `VERTEX_LOCATION` | `europe-west1` | מיקום Vertex AI |
| `LLM_TRANSLATION_TIMEOUT_MS` | `2500` | timeout לפני נפילה ל־v2 |
| `LLM_CONTEXT_SIZE` | `5` | כמה זוגות final קודמים נשלחים כהקשר |

הלקוח יכול לעקוף לכל חיבור: `?targetLanguage=he&speakerGender=female`
(`speakerGender`: `female` / `male` / `unknown`).

## פיתוח

```bash
# בקאנד
cd backend && npm ci && npm test

# ממשק
npm ci && npm run build
npx cap sync android   # ואז בנייה ב־Android Studio
```
