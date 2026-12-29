# Claude reviewer fixtures

Captured from `claude --version` 2.1.358 on 2026-12-29 with the exact reviewer arguments and `--model haiku`.

- `success.json`: real successful call with the review schema. Session and message UUIDs replaced with zeros; credential expiry removed.
- `model-unavailable.json` and `model-unavailable.stderr.txt`: real call with `--model does-not-exist`. Identifiers replaced with zeros.
- `no-session.json`: real call with `HOME` pointing to an empty temporary directory. Identifiers replaced with zeros; credential expiry removed.
- `quota-unverified.json`: synthetic fixture derived from the CLI's documented `api_error_status` 429 / `rate_limit_error` shape. It is unverified because no real quota failure occurred while capturing the samples.
