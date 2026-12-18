# Request Center & Cross-OS Notification Integration (`apps/superagent-tray`)

Files already installed in the `D:\backup from pc asus\Documents Development\superagent\apps\superagent-tray` workspace:

- `src-tauri/src/notifications.rs` — Tauri commands `notify_access_request` & `open_request_center` with `tauri-plugin-notification` for **Windows**, **Linux**, and **macOS** (plus `notify-send` / `osascript` fallback + event emitters `access-manager://new-request` & `access-manager://focus-request-center`).
- `src/utils/osNotification.ts` — Native notification permission & per-`request_id` deduplication helper.
- `src/components/RequestCenterPanel.tsx` — **Request Center** UI panel with **Incoming Access Requests** and **Active Rule Requests** sub-tabs.
- `src/hooks/useRequestCenterState.ts` — Polling & real-time event synchronization from the Access Manager endpoints (`/api/access-manager/requests/incoming` and `/api/access-manager/requests/rules`).
- `src/components/AccessManagerRequestCenterMount.tsx` — Drop-in tab wrapper in **Access Manager** complete with a pending-count badge and a **Test OS Notification** button.
- `src/__tests__/osNotification.test.ts` — Vitest unit test for deduplication and OS notification invocation.

## Entrypoint Wiring Steps

1. **Cargo & Capabilities (`src-tauri/Cargo.toml` & `src-tauri/capabilities/default.json`):**
   - Add `tauri-plugin-notification = "2"` under `[dependencies]`.
   - Add `"notification:default"` to the `permissions` array.
2. **Rust Entrypoint (`src-tauri/src/lib.rs`):**
   - Declare `mod notifications;`.
   - Register `.plugin(tauri_plugin_notification::init())`.
   - Add `notifications::notify_access_request, notifications::open_request_center` to `tauri::generate_handler![...]`.
   - Call `notifications::notify_access_request(...)` from the backend handler when a new `incoming_access` or `active_rule` request arrives.
3. **Frontend Access Manager (`src/App.tsx` / Access Manager component):**
   - Install `@tauri-apps/plugin-notification` (`bun add @tauri-apps/plugin-notification`).
   - Mount `<AccessManagerRequestCenterMount />` as the main part of Access Manager, or render `<RequestCenterPanel />` on the **Request Center** tab.
