# Kirana Voice Ledger

Speak an udhaar (credit) or payment in Indian English, Claude turns it into a ledger entry, you confirm it, and the app keeps each customer's balance. It can also open WhatsApp with a polite payment reminder.

No npm install and no build step. You need Node 18+ (tested on Node 26) and Google Chrome for voice input.

## Run

```bash
node server.js
```

Open http://localhost:3000 in Chrome. Use `PORT=3111 node server.js` for a different port.

The startup log shows which Claude backend is in use:

- **No API key (default):** the server calls the local Claude Code CLI (`claude -p ... --model sonnet --output-format json`). You must be logged in to Claude Code. Each entry takes about 5–15 seconds.
- **With an API key:** the server calls the Anthropic Messages API directly, which is faster.

  ```bash
  ANTHROPIC_API_KEY=sk-ant-... node server.js
  # optional: choose another model
  ANTHROPIC_API_KEY=sk-ant-... CLAUDE_MODEL=claude-sonnet-5 node server.js
  ```

Both backends go through one function, `askClaude()` in `server.js`.

## Demo sentences

Speak these, or type them in the box and press **Add**:

- `Rameshbhai took 2 kilo sugar and one oil packet, 340 rupees on credit`
- `Ramesh bhai paid 200`
- `Sunita aunty ne 5 kilo atta aur ek kilo toor dal liya, five hundred twenty rupees udhaar`
- `Imran gave three hundred rupees`
- `Lakshmi took 2 milk packets and bread` (no amount, so Claude asks a question instead of guessing)
- `hello how are you` (not a ledger entry, so Claude asks a question)

Tip: press **Load demo data** first so that the customer list and reminders have something to show.

## Notes

- The ledger lives in the browser's `localStorage`. **Clear all** asks you to tap twice.
- **Send reminder** opens `https://wa.me/?text=...`, and WhatsApp then asks you which contact to send it to.
- If the room is noisy, type the entry. Typed text goes through the same path as voice.

## Using a `.env` file for the key

Paste your key into `.env` after `ANTHROPIC_API_KEY=`, then start with:

```
node --env-file=.env server.js
```

`.env` is listed in `.gitignore`; never share or commit it.
