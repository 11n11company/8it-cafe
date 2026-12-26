# 8it Cafe — Phase F Production Deployment, APK Signing & Rollback Plan

## 1. Production Safety Invariants (Mandatory)

- `ENABLE_HYBRID_ACTIVATION=false` (kept disabled on Railway production until physical restaurant acceptance passes).
- `ALLOW_PERMANENT_INVOICE_DELETE=false` (preserved).
- Existing Cloud Print Agent behavior remains the safe default (`CLOUD_PRINT_AGENT`).
- **Database Migrations:** No new cloud PostgreSQL migration is required beyond existing `058`, `059`, and `060` (already applied to production).

---

## 2. APK Signing & Upgrade Compatibility Analysis

- Existing production APK on Desktop (`8it-print-agent-production.apk`, `23,585,649` bytes) is signed with the Android Debug keystore (`CN=Android Debug`, `SHA-256: 2f4703ac6cb60eda635daca0957046cb45e363374244414cc1a3179d8de61c8d`).
- **No dedicated production release `.jks`/`.keystore` file exists in the repository or Desktop workspace.**
- Because Android enforces signature matching for in-place upgrades of `com.eightitcafe.printagent`:
  - **Option A (Dedicated Release Keystore — Recommended for Store/Fresh Pilot):** Generate a dedicated release keystore outside git, configure `android-print-agent/keystore.properties`, sign `app-release-unsigned.apk` with `apksigner`, and uninstall the debug-signed APK on pilot tablets before installing the release-signed APK.
  - **Option B (Compatible In-Place Upgrade over `8it-print-agent-production.apk`):** Sign with the matching certificate (`2f4703ac...`) only for internal pilot tablets already running the debug-signed APK.

---

## 3. Controlled Deployment & Rollback Steps

1. Verify `origin/main` (`3d5b04d`) has zero merge conflicts with `feat/android-hybrid-offline-gateway`.
2. Merge `feat/android-hybrid-offline-gateway` into `main` only after explicit approval.
3. Verify Railway & Vercel health with `ENABLE_HYBRID_ACTIVATION=false`.
4. **Rollback:** Revert the merge commit on `main` and redeploy Railway/Vercel; no schema rollback is required because no new cloud migrations were added and all existing cloud-only paths are unchanged.

---

## 4. Physical Restaurant Acceptance Checklist (Pending On-Site Hardware)

- [ ] Install signed APK on actual Android cashier tablet.
- [ ] Connect waiter smartphones to restaurant Wi-Fi and scan Gateway QR.
- [ ] Verify physical kitchen KOT, additional KOT, cancellation KOT, parcel KOT, and `TABLE TRANSFER - NO PREP`.
- [ ] Verify physical 80mm receipt printing and multi-printer routing.
- [ ] Disconnect router WAN while keeping Wi-Fi active; process offline dine-in, parcel, and cash settlement.
- [ ] Test tablet screen lock, backgrounding, and reboot recovery with pending print jobs & outbox.
- [ ] Reconnect WAN and verify automatic Railway PostgreSQL synchronization and exact financial reconciliation.
- [ ] Confirm zero duplicate prints and zero duplicate invoices before enabling `ENABLE_HYBRID_ACTIVATION=true` for the pilot outlet.
