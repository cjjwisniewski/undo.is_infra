# undo.is Infrastructure

This repository contains the Terraform configuration and Cloudflare Workers for **`undo.is`**.

## Architecture

- **Azure Storage Account (`undoissite`, `eastus2`)**: Hosts static site assets in `$web` with TLS 1.2 minimum, `allow_nested_items_to_be_public = false`, blob versioning, 30-day soft delete, and a 30-day noncurrent blob version lifecycle policy.
- **Azure Backend State**: Terraform `.tfstate` is stored in the private `tfstate` blob container on `undoissite`.
- **Cloudflare DNS, TLS & Rulesets**:
  - Proxied `www` and `status` CNAMEs pointing to `undoissite.primary_web_host` plus unproxied `asverify.www` CNAME for Azure custom domain validation.
  - Redirect Ruleset (`http_request_dynamic_redirect`) issuing `301` redirects from apex `undo.is` to `https://www.undo.is` preserving path and query string.
  - Security Headers Ruleset (`http_response_headers_transform`) enforcing CSP (`style-src 'self'` on HTML pages, `default-src 'none'` on `status.undo.is` and `/api/*`), HSTS, COOP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy`.
  - Edge Cache Ruleset (`http_request_cache_settings`) respecting origin `Cache-Control` for static routes while bypassing `/api/*`.
  - Zone settings with `min_tls_version = "1.2"`, `tls_1_3 = "on"`, `always_use_https = "on"`, `brotli = "on"`, `email_obfuscation = "off"`, `rocket_loader = "off"`, and `ssl = "full"`.
  - DNS CAA records restricting issuance to Let's Encrypt, Google Trust Services, and DigiCert.
- **Cloudflare Workers**:
  - `undois-status-api` (`workers/status.js`) with KV namespace `homelab_status` and `HEARTBEAT_TOKEN` secret.
  - `undois-contact-api` (`workers/contact.js`) with KV namespace `undois_contact_ratelimit`, Resend API delivery, and Discord webhook notifications.
- **GitHub Actions OIDC (`github.tf`)**: Azure AD App/SP (`undois-github-deploy`) with federated identity strictly scoped to `repo:cjjwisniewski/undo.is:ref:refs/heads/main`.

## Usage

Required environment variables / secrets:
- `CLOUDFLARE_API_TOKEN`
- `TF_VAR_resend_api_key`
- `TF_VAR_discord_contact_webhook_url`

```bash
export CLOUDFLARE_API_TOKEN="..."
export TF_VAR_resend_api_key="..."
export TF_VAR_discord_contact_webhook_url="..."
terraform init
terraform plan
terraform apply
```

### Worker Tests
```bash
node --check workers/contact.js
node --check workers/status.js
node --test tests/workers.test.mjs
```

### Outputs
- `resource_group_name`
- `storage_account_name`
- `storage_primary_web_endpoint`
- `cloudflare_cname_target`
- `azure_client_id`
- `azure_tenant_id`
- `azure_subscription_id`
- `status_heartbeat_token` (sensitive)
