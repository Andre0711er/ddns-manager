# Test TLS certificate

Self-signed certificate and key for `hooks.test` and `127.0.0.1`, used only by
the webhook sender tests to run a local HTTPS server. Not a secret; never use
it outside the tests.

Regenerate with:

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout key.pem -out cert.pem -days 36500 -subj "/CN=hooks.test" \
  -addext "subjectAltName=DNS:hooks.test,IP:127.0.0.1"
```
