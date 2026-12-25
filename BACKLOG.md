# undo.is_infra Backlog

Running backlog for edge security, Cloudflare Worker hardening, and Azure/Terraform configuration in `undo.is_infra`.

## Status Legend
- `[ ]` Planned
- `[~]` In Progress
- `[x]` Done

---

## 1. Cloudflare Edge & Zone Security (`cloudflare.tf`)
- [x] **Tighten TLS & CSP rules (`cloudflare.tf`)**: set `min_tls_version = "1.2"` and `tls_1_3 = "on"`, remove `'unsafe-inline'` from `style-src` on `www.undo.is`, and apply strict `default-src 'none'` CSP on `status.undo.is` and `www.undo.is/api/*`.
- [ ] **Audit proxied `undo.is` subdomains before switching `ssl = "strict"`**: `undoissite.z20.web.core.windows.net` presents Microsoft's valid `*.z20.web.core.windows.net` cert, but `undois_settings` is zone-wide. Confirm all proxied homelab subdomains have trusted origin certs or apply `ssl = "strict"` per-hostname via a Configuration Rule.
- [ ] **Import/manage apex `@` DNS record & reconcile extra CAA records**: `undo.is` resolves via Cloudflare proxy and live CAA includes `comodoca.com`, `ssl.com`, and `cansignhttpexchanges=yes` outside Terraform state.
- [ ] **Add Cloudflare edge rate limiting rule (`http_ratelimit`)**: throttle `POST` bursts to `/api/contact` and `/api/heartbeat` before Worker/KV invocation.

## 2. Workers Hardening (`workers/status.js`, `workers/contact.js`)
- [x] **Use constant-time comparison for `HEARTBEAT_TOKEN`**.
- [x] **Validate and filter `payload.hosts` before writing to Workers KV**.
- [x] **Harden both Workers & pin `compatibility_date`**: added `core` flag for on-demand `minecraft`, streaming body limit + `try/catch` KV writes in `status.js`, `cacheTtl: 60` + `s-maxage=30` caching, tightened `status.js` CORS, fixed whitespace-only `subject` / non-string field validation, strict `Origin` + `Sec-Fetch-Site` check, fixed-bucket rate limiting with `Retry-After`, Discord markdown link neutralization, partial-failure warning logging, and `node:test` unit tests (`tests/workers.test.mjs`).
- [ ] **Confirm homelab `status-pusher` uses `status.undo.is/api/heartbeat`, then remove legacy `/api/status/heartbeat` route** on `www.undo.is`.

## 3. Azure Storage & CI/CD Hardening (`storage.tf`, `.github/workflows/deploy.yml`)
- [x] **Harden `undoissite` Azure Storage Account (`storage.tf`)**: `allow_nested_items_to_be_public = false`, `min_tls_version = "TLS1_2"`, blob versioning + 30-day soft delete, and `azurerm_storage_management_policy` expiring noncurrent blob versions after 30 days.
- [x] **Pin `actions/checkout`, `actions/setup-node`, and `azure/login` to full commit SHAs**, set `persist-credentials: false`, run `terraform fmt -check` on push, run Worker tests in CI, and only fail on `DESTROY_COUNT > 0` during manual `apply=true` runs.
- [ ] **Pin `hashicorp/setup-terraform` to a full commit SHA** in `.github/workflows/deploy.yml`.
- [ ] **Complete `azurerm_role_assignment.github_deploy_storage` replacement to `$web` scope**: Terraform config is updated in `github.tf`, but CI requires Owner / User Access Administrator to delete the old storage-account-wide assignment. Run `terraform apply` locally with Owner/UAA (or temporarily grant UAA to the infra SP and re-run `deploy.yml` with `apply=true`, `allow_destroy=true`).
- [ ] **Switch Terraform backend auth in CI from storage account keys to Azure AD OIDC**: replace `az storage account keys list` (`ARM_ACCESS_KEY`) in `.github/workflows/deploy.yml` with `use_azuread_auth = true` (`ARM_USE_AZUREAD=true`), assign `Storage Blob Data Contributor` on `tfstate`, and set `shared_access_key_enabled = false` on `undoissite`.
- [ ] **Evaluate upgrading `azurerm` (`~> 3.0` -> `4.x`), `azuread` (`~> 2.0` -> `3.x`), and Terraform (`1.9` -> `1.10+`)**.
