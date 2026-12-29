# Codex reviewer fixtures

Captured from `codex-cli 0.179.0` on 2026-12-29 with the reviewer arguments, `--model gpt-6-luna` and low effort on macOS. All paths, thread ids, commands and decoy contents were replaced; the token counts in `success.jsonl` are from the captured call.

- `success.jsonl`: one real successful call that read a file inside the reviewed copy and returned the review JSON. The `item.started`/`item.completed` pairs show the `--json` event shape.
- `trace.jsonl`: derived from the same event shape with denied read, write and local network commands included so the fake CLI exercises trace extraction without a model call.
- `model-unavailable.jsonl`, `no-session.jsonl`, `quota-unverified.jsonl`: synthetic events matching the error event shapes used by the reference implementation. They are unverified against a real failure because the model was fixed for the isolation runs.
- `invalid-response.jsonl` and `missing-turn-completed.jsonl`: synthetic event streams for invalid responses.
