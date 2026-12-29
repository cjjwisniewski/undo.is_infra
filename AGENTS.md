# undo.is_infra - Agent Guidelines & Repository Specifics

This repository contains the Terraform configuration and Cloudflare Worker code for **`undo.is`** (`cjjwisniewski/undo.is_infra`).

## 1. Git, CI/CD & Documentation Continuity
- **Commit & Push**: Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat(scope):`, `fix(scope):`, `chore(scope):`, `docs(scope):`) and push to `origin/main`.
- **Keep BookStack up to date**: Whenever Azure resources, Cloudflare DNS/rules, Worker endpoints/hosts, or OIDC/CI rules change, update the **`undo.is`** book in BookStack (`HomeLab` shelf, via `bookstack` MCP).

## 2. Terraform Workflow & Safety Guards
- **Remote State**: Backend is `azurerm` in resource group `undoissite`, storage account `undoissite`, container `tfstate`, key `terraform.tfstate`.
- **Required Variables (`variables.tf`)**: `resend_api_key` and `discord_contact_webhook_url` (validated non-empty to prevent wiping live Worker secrets). CI passes these via `TF_VAR_resend_api_key` and `TF_VAR_discord_contact_webhook_url`.
- **No Auto-Apply on Push**: `.github/workflows/deploy.yml` runs Worker syntax/unit tests (`node --check` + `node --test tests/workers.test.mjs`), `terraform fmt -check -recursive`, `terraform validate`, and `terraform plan` on `push` to `main`.
- **Manual Apply via `workflow_dispatch`**: Trigger `workflow_dispatch` with `apply=true` (plus optional `allow_destroy=true` and `untaint_address`).
- **Destructive-Plan Guard**: Plan-only runs emit a warning if `DESTROY_COUNT > 0`. Manual `apply=true` runs abort if `DESTROY_COUNT > 0` unless `allow_destroy=true` is explicitly set.
- **Local Runs**: Require `CLOUDFLARE_API_TOKEN`, `TF_VAR_resend_api_key`, `TF_VAR_discord_contact_webhook_url`, and Azure authentication (`az login` / `ARM_ACCESS_KEY`).

## 3. Infrastructure Coupling & Invariants
- **Azure Custom Domain & Lifecycle (`storage.tf`)**:
  - `azurerm_storage_account.static_site` (`undoissite`, `eastus2`, `StorageV2`, `Standard_LRS`) enforces `min_tls_version = "TLS1_2"`, `allow_nested_items_to_be_public = false`, blob versioning, 30-day soft delete, and binds `www.undo.is` (`use_subdomain = true`), depending on `cloudflare_record.asverify`.
  - `azurerm_storage_management_policy.static_site_lifecycle` expires noncurrent blob versions after 30 days.
  - `cloudflare_record.asverify` (`asverify.www` -> `asverify.undoissite.z20.web.core.windows.net`) **must remain `proxied = false`** so Azure can validate the domain.
- **Cloudflare Edge & Redirects (`cloudflare.tf`)**:
  - `www` and `status` CNAMEs -> `undoissite` `primary_web_host` (`proxied = true`).
  - `cloudflare_ruleset.root_to_www` (`http_request_dynamic_redirect`) redirects apex `undo.is` -> `https://www.undo.is{path}` (`301`, preserving query strings).
  - Zone SSL is `full` (until all proxied `undo.is` homelab subdomains are audited for trusted origin certs) with `min_tls_version = "1.2"`, `tls_1_3 = "on"`, `always_use_https = "on"`, `automatic_https_rewrites = "on"`, `brotli = "on"`, `email_obfuscation = "off"`, and `rocket_loader = "off"`.
  - `cloudflare_ruleset.security_headers` applies two rules: static HTML CSP (`style-src 'self'`, `script-src 'self' 'unsafe-inline'` intersected with SvelteKit's meta CSP script hashes) on `www.undo.is` non-`/api/` paths, and strict API CSP (`default-src 'none'; frame-ancestors 'none'; base-uri 'none'`) on `status.undo.is` and `www.undo.is/api/*`.
  - `cloudflare_ruleset.cache_rules` caches static routes on `www.undo.is` respecting origin `Cache-Control` while bypassing `/api/*`.
- **GitHub Actions OIDC (`github.tf`)**:
  - `undois-github-deploy` Azure AD App/SP has a federated identity credential scoped strictly to `repo:cjjwisniewski/undo.is:ref:refs/heads/main` with `Storage Blob Data Contributor` scoped to `$web`.
  - `azuread_application` uses `lifecycle { ignore_changes = [owners] }`, and `azuread_service_principal` uses `lifecycle { ignore_changes = [owners, app_role_assignment_required] }`; preserve these to avoid spurious diffs.

## 4. Cloudflare Workers
- **Homelab Status API (`workers/status.js`)**:
  - Deployed via `cloudflare_workers_script.status_api` (`undois-status-api`, `module = true`, `compatibility_date = "2025-12-01"`) with KV namespace `homelab_status` (`STATUS_KV`) and `HEARTBEAT_TOKEN` secret.
  - Routes: `www.undo.is/api/status*` and `status.undo.is/*` (non-API requests on `status.undo.is` redirect `302` to `https://www.undo.is/status/`).
  - `EXPECTED_HOSTS` maps internal `hostId`s (`intelligence-1`, `glados-core-1`, `adventure-2`, `adventure-1`) to public IDs (`docker-host`, `vm-host`, `valheim`, `minecraft`) with `core: true/false`. Game servers `valheim` and `minecraft` (`core: false`) are excluded from `allCoreOnline` so `overall` stays `"operational"` when only on-demand game servers are offline.
  - `STALE_AFTER_MS` is `11 * 60 * 1000` (11 minutes). `GET /api/status` uses KV `cacheTtl: 60` and `Cache-Control: public, max-age=15, s-maxage=30` (bypassed when `?ts=` is passed).
  - CORS allows `https://www.undo.is` and `https://status.undo.is` (`GET, HEAD, OPTIONS`).
- **Contact Form API (`workers/contact.js`)**:
  - Deployed via `cloudflare_workers_script.contact_api` (`undois-contact-api`, `module = true`, `compatibility_date = "2025-12-01"`) with KV namespace `undois_contact_ratelimit` (`RATE_LIMIT_KV`), `TO_EMAIL`, `FROM_EMAIL`, `RESEND_API_KEY`, and `DISCORD_WEBHOOK_URL`.
  - Route: `www.undo.is/api/contact*`. Enforces strict `Origin === "https://www.undo.is"` and `Sec-Fetch-Site === "same-origin"`, strict field types, fixed-bucket IP rate limiting with `Retry-After`, Markdown link neutralization for Discord embeds, and `Promise.allSettled` delivery logging.
- Changes to `workers/*.js` are only live after `terraform apply` (or `workflow_dispatch` with `apply=true`).
