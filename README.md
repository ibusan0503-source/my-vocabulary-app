# My Vocabulary — Personal iPhone PWA

A personal vocabulary trainer with local browser storage, FSRS-7 spaced-repetition scheduling, and automatic Gemini example generation through a Netlify Function.

## Included
- Add, edit, delete, search and filter English vocabulary.
- User-entered Japanese meanings and personal notes.
- On registration, automatically generate one concise English example (about 15–20 words), Japanese translation, and a brief nuance note suitable for TOEFL iBT 90–100 preparation.
- Regenerate examples from a word detail card.
- Separate FSRS-7 cards for English → Japanese, Japanese → English, and example cloze practice.
- Again / Hard / Good / Easy ratings.
- 90% desired retention, 1m / 10m learning steps, 10m relearning step.
- Local backup export/import as JSON.
- PWA manifest and service worker shell cache.

## Deploy (required for automatic AI generation)

The app calls `/.netlify/functions/generate-example`. The Gemini API key stays in Netlify's server environment and is never placed in browser JavaScript.

1. Deploy this entire project to Netlify using a Git-connected deploy or the Netlify CLI. The `netlify.toml` file configures the functions directory. A simple static-only drag-and-drop deploy is not sufficient for the serverless function.
2. In Netlify, open **Site configuration → Environment variables** and add:
   - `GEMINI_API_KEY` — your secret Google AI Studio API key.
   - `APP_ACCESS_CODE` — choose a separate private passcode for your own app. Do not reuse the Gemini API key.
   - `GEMINI_MODEL` — optional; defaults to `gemini-3.8-flash` (listed on the Gemini API Free tier, subject to account/region eligibility and quotas).
3. Make sure the variables are available to Functions, then redeploy the site so the function receives them.
4. Open your deployed site on iPhone, go to **設定**, enter the same `APP_ACCESS_CODE`, and save it on that iPhone.
5. Add the site to the iPhone Home Screen from Safari (Share → Add to Home Screen).

Do not put the Gemini API key in `index.html`, `app.js`, a Git repository, or the app's settings screen. The app settings screen accepts only the separate `APP_ACCESS_CODE`.

## API behaviour
- Uses the Gemini API `generateContent` endpoint. The default model is `gemini-3.8-flash` (overridable with the `GEMINI_MODEL` environment variable).
- Server-side request uses `store: false`.
- Only the word, learner-entered meaning, and optional note are sent to Gemini for generation.
- The Gemini API Free tier can be used without enabling billing when the Google project/account is eligible. Free-tier quotas and availability are controlled by Google and can change. If the project is marked “Free tier unavailable”, this app cannot bypass that restriction.
- The function checks the app passcode and limits field lengths. The deployment URL is otherwise public; do not share the app passcode. For production use beyond one personal device, add stronger authentication and rate limiting.

## Run locally
Serve the `public/` folder over localhost or HTTPS. ES modules and service workers do not work reliably from a `file://` URL. The FSRS package is loaded from `https://esm.sh/ts-fsrs@6.0.1?bundle`; the browser needs internet access to load this module when starting or reloading the app.

## Data privacy
Vocabulary, ratings, and review history are stored in this browser's localStorage. They are not synchronised to another device. Export a JSON backup regularly. Clearing this browser's website data can erase the saved collection. When generating examples, the word, user-entered meaning, and optional note are sent to Gemini via the Netlify Function.

## FSRS reference
- `ts-fsrs` package: https://www.npmjs.com/package/ts-fsrs
- Quick start: https://open-spaced-repetition.github.io/ts-fsrs/guide/quick-start
