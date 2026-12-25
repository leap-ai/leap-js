# Security Policy

## Reporting a vulnerability

Do not open a public GitHub issue for a security vulnerability.

Use GitHub's **Report a vulnerability** button under the **Security** tab of this repository, or email `support@mail.tryleap.ai` with details and reproduction steps.

## Key handling

- Keep `LEAP_API_KEY` on the server or in a local shell environment variable. Never embed it in browser or mobile bundles.
- Signed upload URLs (`PUT upload_url`) and signed output URLs (`downloadOutput`) never receive `x-api-key` or `Authorization`.
