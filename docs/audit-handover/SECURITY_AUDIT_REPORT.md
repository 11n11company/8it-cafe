# 7. Security Audit Report

## Controls Verified
- **Authentication & Token Revocation**: `bcrypt` password hashing, JWT verification with `token_version` & `revoked_tokens` table check on `/auth/me` and logout (`backend/tests/auth.test.js` PASS).
- **Offline Auth Isolation**: Migration `006` wipes replicated password hashes on Android; local login uses gateway-scoped PBKDF2 verifiers & 4-digit PINs (`SeamlessHybridAuthAndRoutingTest` PASS).
- **Tenant & Outlet Isolation**: Every query scopes by `company_id` / `outlet_id`; `hybridAuthorityGuard` enforces single active writer (`CLOUD_PRIMARY` vs `LOCAL_FAILOVER`).
- **LAN TLS & Gateway Auth**: `LocalLanTlsTerminator` provides TLS on `:8444` with gateway CA certificate; gateway-to-cloud sync uses per-gateway credentials hashed in `hybrid_gateways` and stored in `CredentialVault` on Android.
- **QR Guest Scoping**: Public menu `/menu/:tableToken` uses `X-Guest-Token` scoped to a single `qr_guest_session` (`digital-menu.service.js`), preventing cross-customer order access.

## Findings
| ID | Severity | Area | Finding & Status |
| :--- | :--- | :--- | :--- |
| SEC-01 | **P2** | `backend/src/app.js` CORS | Allows `127.0.0.1:*`, `localhost:*`, and `https://<RFC-1918>:*` for bundled WebView direct Railway calls under `CLOUD_PRIMARY`. Safe for POS LAN, but should be documented in security posture. |
| SEC-02 | **P2** | `GatewaySettingsActivity.kt` Backup Key | Line 122 uses deterministic fallback `"8it-local-backup-key"` for one-click backup unless passphrase-derived `GatewayBackupManager.deriveRecoveryKey` is used. Recommend enforcing passphrase or Android Keystore key. |
| SEC-03 | **P3** | Test Credentials / Secrets | No production secrets exposed in repo (`.env` gitignored; `.env.example` clean). |
