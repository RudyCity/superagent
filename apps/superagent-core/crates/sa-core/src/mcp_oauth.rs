//! Native OAuth 2.1 store + routes for the MCP owner gateway.
//!
//! Port of mcpOAuthStore.ts + mcpDurableOAuthStore.ts (HMAC-authenticated
//! snapshot, DPAPI-protected issuer key via PowerShell ProtectedData for
//! byte-compatibility with TS-written key files) + mcpOAuthRoutes.ts
//! handler semantics (discovery, DCR, authorize consent, token
//! exchange/refresh, access-setup tickets) and mcpOAuthAudit.ts
//! allow-listed audit logging. Raw codes/tokens are never persisted
//! (SHA-256 hashes only), exactly as in TS.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::rune_natives::{now_ms_i64, rand_bytes};

pub const OAUTH_SCOPES: [&str; 3] = ["mcp:tools", "mcp:tools:write", "mcp:tools:admin"];
const AUTH_REQUEST_TTL_MS: i64 = 10 * 60 * 1000;
const AUTH_CODE_TTL_MS: i64 = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS: i64 = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const ACCESS_SETUP_TTL_MS: i64 = 10 * 60 * 1000;
const ACCESS_SETUP_MAX_PENDING: usize = 32;
pub const DISABLED_BOOTSTRAP_HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

fn sha256_hex(input: &str) -> String {
    hex_encode(&Sha256::digest(input.as_bytes()))
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn random_token() -> String {
    // 32 random bytes, base64url without padding (mirrors TS randomToken).
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    URL_SAFE_NO_PAD.encode(rand_bytes(32))
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    da.as_slice() == db.as_slice()
}

fn verify_pkce_s256(verifier: &str, challenge: &str) -> bool {
    if verifier.is_empty() || challenge.is_empty() {
        return false;
    }
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let computed = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    computed == challenge
}

pub fn is_allowed_oauth_redirect_uri(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 2048 || raw != raw.trim() || raw.contains('#') || raw.contains('\\') {
        return false;
    }
    if raw.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f) {
        return false;
    }
    let Some(rest) = raw.split_once("://") else {
        return false;
    };
    let (scheme, after) = rest;
    let authority = after.split(['/', '?']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host_only = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("").to_string()
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };
    match scheme {
        "https" => true,
        "http" => {
            let h = host_only.to_lowercase();
            h == "localhost" || h == "127.0.0.1" || h == "::1"
        }
        _ => false,
    }
}

pub fn sanitize_owner_connection_name(raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.len() > 100
        || raw.chars().any(|c| {
            let u = c as u32;
            u < 0x20 || u == 0x7f || (0x202a..=0x202e).contains(&u) || (0x2066..=0x2069).contains(&u)
        })
    {
        return Err("Invalid connection name".to_string());
    }
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.len() > 64 {
        return Err("Invalid connection name".to_string());
    }
    Ok(Some(collapsed))
}

// ---------------------------------------------------------------------------
// Records (serde shapes mirror TS interfaces exactly for snapshot compat)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAuthorizationRequest {
    pub request_id: String,
    pub client_id: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub code_challenge_method: String,
    pub scope: Vec<String>,
    pub state: String,
    pub created_at: i64,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_connection_name: Option<String>,
    pub approved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationCodeRecord {
    pub code_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_connection_name: Option<String>,
    pub client_id: String,
    pub redirect_uri: String,
    pub code_challenge: String,
    pub scope: Vec<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub used: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRecord {
    pub token_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_connection_name: Option<String>,
    pub client_id: String,
    pub scope: Vec<String>,
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredClient {
    pub client_id: String,
    pub redirect_uris: Vec<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_endpoint_auth_method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_types: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_types: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStateSnapshot {
    pub schema_version: i64,
    pub issuer: String,
    pub saved_at: i64,
    pub clients: Vec<RegisteredClient>,
    pub requests: Vec<PendingAuthorizationRequest>,
    pub codes: Vec<AuthorizationCodeRecord>,
    pub access: Vec<TokenRecord>,
    pub refresh: Vec<TokenRecord>,
}

#[derive(Default)]
pub struct OAuthStore {
    pub clients: HashMap<String, RegisteredClient>,
    pub requests: HashMap<String, PendingAuthorizationRequest>,
    pub codes: HashMap<String, AuthorizationCodeRecord>,
    pub access_tokens: HashMap<String, TokenRecord>,
    pub refresh_tokens: HashMap<String, TokenRecord>,
}

impl OAuthStore {
    pub fn register_client(
        &mut self,
        client_id: &str,
        redirect_uris: Vec<String>,
        client_name: Option<String>,
        token_endpoint_auth_method: Option<String>,
        grant_types: Option<Vec<String>>,
        response_types: Option<Vec<String>>,
    ) -> Result<RegisteredClient, String> {
        if client_id.is_empty() || redirect_uris.is_empty() {
            return Err("clientId and at least one redirectUri are required".to_string());
        }
        if redirect_uris.len() > 16 {
            return Err("Too many redirect URIs".to_string());
        }
        if self.clients.contains_key(client_id) {
            return Err("client_id already registered; existing client cannot be overwritten".to_string());
        }
        for uri in &redirect_uris {
            if uri.contains('#') {
                return Err("redirect_uri must not contain a fragment".to_string());
            }
            if !is_allowed_oauth_redirect_uri(uri) {
                return Err("redirect_uri must use https (or exact http loopback)".to_string());
            }
        }
        let client = RegisteredClient {
            client_id: client_id.to_string(),
            redirect_uris,
            created_at: now_ms_i64(),
            client_name,
            token_endpoint_auth_method: Some(token_endpoint_auth_method.unwrap_or_else(|| "none".to_string())),
            grant_types: Some(grant_types.unwrap_or_else(|| vec!["authorization_code".to_string(), "refresh_token".to_string()])),
            response_types: Some(response_types.unwrap_or_else(|| vec!["code".to_string()])),
        };
        self.clients.insert(client_id.to_string(), client.clone());
        Ok(client)
    }

    pub fn get_client(&self, client_id: &str) -> Option<&RegisteredClient> {
        self.clients.get(client_id)
    }

    pub fn create_authorization_request(
        &mut self,
        client_id: &str,
        redirect_uri: &str,
        code_challenge: &str,
        code_challenge_method: &str,
        scope: Vec<String>,
        state: &str,
        resource: Option<String>,
    ) -> Result<PendingAuthorizationRequest, String> {
        let client = self
            .clients
            .get(client_id)
            .ok_or_else(|| "unknown client_id".to_string())?;
        if !client.redirect_uris.iter().any(|u| u == redirect_uri) {
            return Err("redirect_uri not registered for client".to_string());
        }
        if code_challenge_method != "S256" {
            return Err("only PKCE S256 is supported".to_string());
        }
        if code_challenge.is_empty() {
            return Err("code_challenge is required".to_string());
        }
        if let Some(res) = &resource {
            if res.contains('#') || !res.contains("://") {
                return Err("resource must be a valid absolute URI without a fragment".to_string());
            }
        }
        let now = now_ms_i64();
        let req = PendingAuthorizationRequest {
            request_id: random_token(),
            client_id: client_id.to_string(),
            redirect_uri: redirect_uri.to_string(),
            code_challenge: code_challenge.to_string(),
            code_challenge_method: "S256".to_string(),
            scope,
            state: state.to_string(),
            created_at: now,
            expires_at: now + AUTH_REQUEST_TTL_MS,
            owner_connection_name: None,
            approved: false,
            resource,
        };
        self.requests.insert(req.request_id.clone(), req.clone());
        Ok(req)
    }

    pub fn get_authorization_request(&self, request_id: &str) -> Option<&PendingAuthorizationRequest> {
        self.requests.get(request_id)
    }

    pub fn approve_authorization_request(
        &mut self,
        request_id: &str,
        approved: bool,
        owner_connection_name: Option<&str>,
    ) -> Result<String, String> {
        let req = self
            .requests
            .get(request_id)
            .cloned()
            .ok_or_else(|| "unknown authorization request".to_string())?;
        if now_ms_i64() > req.expires_at {
            self.requests.remove(request_id);
            return Err("authorization request expired".to_string());
        }
        if !approved {
            self.requests.remove(request_id);
            return Err("owner denied the authorization request".to_string());
        }
        let approved_name = match sanitize_owner_connection_name(owner_connection_name) {
            Ok(v) => v,
            Err(_) => return Err("invalid connection name".to_string()),
        };
        let code = random_token();
        let now = now_ms_i64();
        self.codes.insert(
            sha256_hex(&code),
            AuthorizationCodeRecord {
                code_hash: sha256_hex(&code),
                owner_connection_name: approved_name.clone(),
                client_id: req.client_id.clone(),
                redirect_uri: req.redirect_uri.clone(),
                code_challenge: req.code_challenge.clone(),
                scope: req.scope.clone(),
                created_at: now,
                expires_at: now + AUTH_CODE_TTL_MS,
                used: false,
                resource: req.resource.clone(),
            },
        );
        if let Some(stored) = self.requests.get_mut(request_id) {
            stored.approved = true;
            stored.owner_connection_name = approved_name;
        }
        self.requests.remove(request_id);
        Ok(code)
    }

    pub fn exchange_code(
        &mut self,
        code: &str,
        client_id: &str,
        redirect_uri: &str,
        code_verifier: &str,
        resource: Option<&str>,
    ) -> Result<(String, String, Vec<String>, Option<String>), String> {
        let hash = sha256_hex(code);
        let rec = match self.codes.get(&hash) {
            Some(r) => r.clone(),
            None => return Err("invalid authorization code".to_string()),
        };
        if rec.used {
            return Err("authorization code already used".to_string());
        }
        if now_ms_i64() > rec.expires_at {
            self.codes.remove(&hash);
            return Err("authorization code expired".to_string());
        }
        if rec.client_id != client_id {
            return Err("client_id mismatch".to_string());
        }
        if rec.redirect_uri != redirect_uri {
            return Err("redirect_uri mismatch".to_string());
        }
        if !verify_pkce_s256(code_verifier, &rec.code_challenge) {
            return Err("PKCE verification failed".to_string());
        }
        if let (Some(want), Some(have)) = (resource, &rec.resource) {
            if want != have {
                return Err("resource mismatch".to_string());
            }
        }
        if let Some(stored) = self.codes.get_mut(&hash) {
            stored.used = true;
        }
        let bound_resource = resource.map(|s| s.to_string()).or_else(|| rec.resource.clone());
        let now = now_ms_i64();
        let access_token = random_token();
        let refresh_token = random_token();
        self.access_tokens.insert(
            sha256_hex(&access_token),
            TokenRecord {
                token_hash: sha256_hex(&access_token),
                owner_connection_name: rec.owner_connection_name.clone(),
                client_id: rec.client_id.clone(),
                scope: rec.scope.clone(),
                created_at: now,
                expires_at: now + ACCESS_TOKEN_TTL_MS,
                revoked: false,
                resource: bound_resource.clone(),
            },
        );
        self.refresh_tokens.insert(
            sha256_hex(&refresh_token),
            TokenRecord {
                token_hash: sha256_hex(&refresh_token),
                owner_connection_name: rec.owner_connection_name.clone(),
                client_id: rec.client_id.clone(),
                scope: rec.scope.clone(),
                created_at: now,
                expires_at: now + REFRESH_TOKEN_TTL_MS,
                revoked: false,
                resource: bound_resource.clone(),
            },
        );
        Ok((access_token, refresh_token, rec.scope.clone(), bound_resource))
    }

    pub fn verify_access_token(&self, token: &str, expected_resource: Option<&str>) -> Option<TokenRecord> {
        if token.is_empty() {
            return None;
        }
        let rec = self.access_tokens.get(&sha256_hex(token))?;
        if rec.revoked || now_ms_i64() > rec.expires_at {
            return None;
        }
        if let (Some(expected), Some(actual)) = (expected_resource, &rec.resource) {
            let norm_expected = expected.trim_end_matches('/');
            let norm_actual = actual.trim_end_matches('/');
            let matches = norm_actual == norm_expected
                || norm_expected == format!("{norm_actual}/mcp")
                || norm_actual == format!("{norm_expected}/mcp");
            if !matches {
                return None;
            }
        }
        Some(rec.clone())
    }

    pub fn rotate_refresh_token(
        &mut self,
        refresh_token: &str,
        requested_resource: Option<&str>,
    ) -> Result<(String, String, Vec<String>, Option<String>), String> {
        if refresh_token.is_empty() {
            return Err("refresh_token required".to_string());
        }
        let hash = sha256_hex(refresh_token);
        let rec = match self.refresh_tokens.get(&hash) {
            Some(r) => r.clone(),
            None => return Err("invalid refresh token".to_string()),
        };
        if rec.revoked {
            return Err("refresh token already rotated".to_string());
        }
        if now_ms_i64() > rec.expires_at {
            return Err("refresh token expired".to_string());
        }
        if let (Some(want), Some(have)) = (requested_resource, &rec.resource) {
            let norm_want = want.trim_end_matches('/');
            let norm_have = have.trim_end_matches('/');
            let matches = norm_have == norm_want
                || norm_want == format!("{norm_have}/mcp")
                || norm_have == format!("{norm_want}/mcp");
            if !matches {
                return Err("resource mismatch".to_string());
            }
        }
        if let Some(stored) = self.refresh_tokens.get_mut(&hash) {
            stored.revoked = true;
        }
        let now = now_ms_i64();
        let access_token = random_token();
        let new_refresh = random_token();
        self.access_tokens.insert(
            sha256_hex(&access_token),
            TokenRecord {
                token_hash: sha256_hex(&access_token),
                owner_connection_name: rec.owner_connection_name.clone(),
                client_id: rec.client_id.clone(),
                scope: rec.scope.clone(),
                created_at: now,
                expires_at: now + ACCESS_TOKEN_TTL_MS,
                revoked: false,
                resource: rec.resource.clone(),
            },
        );
        self.refresh_tokens.insert(
            sha256_hex(&new_refresh),
            TokenRecord {
                token_hash: sha256_hex(&new_refresh),
                owner_connection_name: rec.owner_connection_name.clone(),
                client_id: rec.client_id.clone(),
                scope: rec.scope.clone(),
                created_at: now,
                expires_at: now + REFRESH_TOKEN_TTL_MS,
                revoked: false,
                resource: rec.resource.clone(),
            },
        );
        Ok((access_token, new_refresh, rec.scope.clone(), rec.resource.clone()))
    }

    pub fn revoke_token(&mut self, token: &str) -> bool {
        let h = sha256_hex(token);
        if let Some(rec) = self.access_tokens.get_mut(&h) {
            rec.revoked = true;
            return true;
        }
        if let Some(rec) = self.refresh_tokens.get_mut(&h) {
            rec.revoked = true;
            return true;
        }
        false
    }

    pub fn cleanup_expired(&mut self) -> usize {
        let now = now_ms_i64();
        let before = self.requests.len() + self.codes.len() + self.access_tokens.len() + self.refresh_tokens.len();
        self.requests.retain(|_, r| now <= r.expires_at);
        self.codes.retain(|_, r| now <= r.expires_at);
        self.access_tokens.retain(|_, r| now <= r.expires_at);
        self.refresh_tokens.retain(|_, r| now <= r.expires_at);
        before - (self.requests.len() + self.codes.len() + self.access_tokens.len() + self.refresh_tokens.len())
    }

    pub fn export_snapshot(&self, issuer: &str) -> OAuthStateSnapshot {
        OAuthStateSnapshot {
            schema_version: 1,
            issuer: issuer.to_string(),
            saved_at: now_ms_i64(),
            clients: self.clients.values().cloned().collect(),
            requests: self.requests.values().cloned().collect(),
            codes: self.codes.values().cloned().collect(),
            access: self.access_tokens.values().cloned().collect(),
            refresh: self.refresh_tokens.values().cloned().collect(),
        }
    }

    pub fn restore_snapshot(&mut self, snapshot: &OAuthStateSnapshot, issuer: &str) -> Result<(), String> {
        if snapshot.schema_version != 1
            || snapshot.issuer != issuer
            || snapshot.saved_at <= 0
            || snapshot.clients.len() > 10000
            || snapshot.requests.len() > 10000
            || snapshot.codes.len() > 10000
            || snapshot.access.len() > 50000
            || snapshot.refresh.len() > 50000
        {
            return Err("Corrupt or foreign OAuth issuer state".to_string());
        }
        let valid_token = |t: &TokenRecord| {
            is_hex64(&t.token_hash)
                && !t.client_id.is_empty()
                && t.owner_connection_name
                    .as_ref()
                    .map(|n| sanitize_owner_connection_name(Some(n)).map(|v| v.as_deref() == Some(n.as_str())).unwrap_or(false))
                    .unwrap_or(true)
                && t.expires_at > 0
                && t.created_at > 0
        };
        let mut clients: HashMap<String, RegisteredClient> = HashMap::new();
        for row in &snapshot.clients {
            if row.client_id.is_empty() || row.redirect_uris.is_empty() {
                return Err("Invalid persisted OAuth record".to_string());
            }
            if clients.insert(row.client_id.clone(), row.clone()).is_some() {
                return Err("Duplicate persisted OAuth record".to_string());
            }
        }
        let mut requests: HashMap<String, PendingAuthorizationRequest> = HashMap::new();
        for row in &snapshot.requests {
            if row.request_id.len() < 12 || !clients.contains_key(&row.client_id) || row.expires_at <= 0 {
                return Err("Invalid persisted OAuth record".to_string());
            }
            if requests.insert(row.request_id.clone(), row.clone()).is_some() {
                return Err("Duplicate persisted OAuth record".to_string());
            }
        }
        let mut codes: HashMap<String, AuthorizationCodeRecord> = HashMap::new();
        for row in &snapshot.codes {
            if !is_hex64(&row.code_hash) || !clients.contains_key(&row.client_id) || row.expires_at <= 0 {
                return Err("Invalid persisted OAuth record".to_string());
            }
            if codes.insert(row.code_hash.clone(), row.clone()).is_some() {
                return Err("Duplicate persisted OAuth record".to_string());
            }
        }
        let mut access: HashMap<String, TokenRecord> = HashMap::new();
        for row in &snapshot.access {
            if !valid_token(row) || !clients.contains_key(&row.client_id) {
                return Err("Invalid persisted OAuth record".to_string());
            }
            if access.insert(row.token_hash.clone(), row.clone()).is_some() {
                return Err("Duplicate persisted OAuth record".to_string());
            }
        }
        let mut refresh: HashMap<String, TokenRecord> = HashMap::new();
        for row in &snapshot.refresh {
            if !valid_token(row) || !clients.contains_key(&row.client_id) {
                return Err("Invalid persisted OAuth record".to_string());
            }
            if refresh.insert(row.token_hash.clone(), row.clone()).is_some() {
                return Err("Duplicate persisted OAuth record".to_string());
            }
        }
        self.clients = clients;
        self.requests = requests;
        self.codes = codes;
        self.access_tokens = access;
        self.refresh_tokens = refresh;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Durable store (HMAC snapshot + DPAPI/raw key, mirrors TS behavior)
// ---------------------------------------------------------------------------

const DPAPI_ENTROPY: &str = "SuperAgent:IndependentMcpOAuthKey:v1";

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = key_block[i] ^ 0x36;
        opad[i] = key_block[i] ^ 0x5c;
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().to_vec()
}

fn dpapi_run(operation: &str, value: &[u8]) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use std::io::Write as _;
    let max_in = if operation == "protect" { 4096 } else { 16384 };
    if value.is_empty() || value.len() > max_in {
        return Err("Invalid DPAPI material size".to_string());
    }
    let method = if operation == "protect" { "Protect" } else { "Unprotect" };
    let script = format!(
        "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$encoded=[Console]::In.ReadToEnd().Trim();$data=[Convert]::FromBase64String($encoded);$entropy=[Text.Encoding]::UTF8.GetBytes('{DPAPI_ENTROPY}');$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser;$result=[Security.Cryptography.ProtectedData]::{method}($data,$entropy,$scope);[Console]::Out.Write([Convert]::ToBase64String($result))"
    );
    let mut child = crate::exec_helpers::hide_console(
        std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped()),
    )
    .spawn()
        .map_err(|e| format!("DPAPI {operation} refused: {e}"))?;
    {
        let stdin = child.stdin.as_mut().ok_or("DPAPI stdin unavailable")?;
        stdin
            .write_all(STANDARD.encode(value).as_bytes())
            .map_err(|e| format!("DPAPI {operation} refused: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("DPAPI {operation} refused: {e}"))?;
    let stdout_text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success()
        || stdout_text.len() > 32768
        || !stdout_text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
    {
        return Err(format!("DPAPI {operation} refused: OS identity unavailable or key corrupted"));
    }
    STANDARD
        .decode(&stdout_text)
        .map_err(|_| format!("DPAPI returned malformed output"))
}

fn extract_payload_raw(envelope_text: &str) -> Option<String> {
    let marker = "\"payload\":";
    let start = envelope_text.find(marker)? + marker.len();
    let rest = &envelope_text[start..];
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    for (idx, ch) in rest.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        match ch {
            '"' => in_string = true,
            '{' | '[' => depth += 1,
            '}' | ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(rest[..=idx].to_string());
                }
            }
            _ => {}
        }
    }
    None
}

fn safe_state_file(file: &Path, max: u64) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(file).map_err(|e| e.to_string())?;
    if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > max {
        return Err("Untrusted OAuth storage file".to_string());
    }
    Ok(())
}

pub struct DurableOAuthStore {
    store: OAuthStore,
    key: [u8; 32],
    state_path: PathBuf,
    issuer: String,
    last_committed_mac: Option<String>,
    unusable: bool,
}

#[derive(Serialize, Deserialize)]
struct SnapshotEnvelope {
    version: i64,
    payload: OAuthStateSnapshot,
    mac: String,
}

/// Stable issuer-scoped state directory (parity with TS `issuerOAuthStateDir`):
/// `<config_dir>/mcp-oauth/issuer-<sha256(normalized_issuer)[..16]>`.
/// Different issuers (e.g. rotating Cloudflare Quick Tunnel hostnames) never share state.
pub fn issuer_oauth_state_dir(config_dir: &Path, issuer: &str) -> PathBuf {
    let normalized = issuer.trim().trim_end_matches('/');
    let digest = sha256_hex(normalized);
    config_dir
        .join("mcp-oauth")
        .join(format!("issuer-{}", &digest[..16]))
}

impl DurableOAuthStore {
    pub fn load(profile_dir: &Path, issuer: &str) -> Result<Self, String> {
        let issuer_ok = {
            let https_ok = issuer
                .strip_prefix("https://")
                .map(|rest| {
                    let host = rest.split('/').next().unwrap_or("");
                    !host.is_empty()
                        && !host.chars().any(|c| c.is_whitespace() || c == '?' || c == '#')
                })
                .unwrap_or(false);
            let loopback_ok = issuer
                .strip_prefix("http://127.0.0.1:")
                .map(|port| (4..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit()))
                .unwrap_or(false);
            https_ok || loopback_ok
        };
        if !issuer_ok {
            return Err("Durable issuer must be explicit HTTPS or staging loopback".to_string());
        }
        let dir = profile_dir.to_path_buf();
        if !dir.is_absolute() || !dir.is_dir() || std::fs::symlink_metadata(&dir).map(|m| m.file_type().is_symlink()).unwrap_or(false) {
            return Err("Invalid OAuth profile".to_string());
        }
        let key_mode_raw = std::env::var("SUPERAGENT_MCP_OAUTH_KEY_MODE").unwrap_or_default();
        let key_mode = if key_mode_raw.is_empty() {
            "windows-dpapi".to_string()
        } else {
            key_mode_raw
        };
        if key_mode != "raw-test" && key_mode != "windows-dpapi" {
            return Err("Unknown OAuth key protection mode".to_string());
        }
        if key_mode == "raw-test"
            && std::env::var("SUPERAGENT_MCP_OAUTH_STAGING").map(|v| v != "1").unwrap_or(true)
        {
            return Err("Plain OAuth staging key is forbidden outside isolated tests".to_string());
        }
        let raw_path = dir.join("oauth-state.key");
        let protected_path = dir.join("oauth-state.key.dpapi");
        let (key_path, foreign_path) = if key_mode == "windows-dpapi" {
            (protected_path, raw_path)
        } else {
            (raw_path, protected_path)
        };
        let state_path = dir.join("oauth-state.json");
        if foreign_path.exists() {
            return Err("Issuer key format mismatch; no automatic downgrade or migration".to_string());
        }
        let has_key = key_path.exists();
        let has_state = state_path.exists();
        if has_state && !has_key {
            return Err("OAuth issuer key missing; refusing state reset".to_string());
        }
        if !has_key {
            let key = rand_bytes(32);
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut f = opts.open(&key_path).map_err(|e| e.to_string())?;
            if key_mode == "windows-dpapi" {
                let encrypted = dpapi_run("protect", &key)?;
                use base64::{engine::general_purpose::STANDARD, Engine as _};
                let envelope = json!({
                    "version": 1,
                    "scope": "WindowsCurrentUser",
                    "scheme": "DPAPI-SHA256-v1",
                    "data": STANDARD.encode(&encrypted),
                });
                f.write_all(serde_json::to_string(&envelope).unwrap_or_default().as_bytes())
                    .map_err(|e| e.to_string())?;
            } else {
                f.write_all(&key).map_err(|e| e.to_string())?;
            }
        }
        safe_state_file(&key_path, 12_000_000)?;
        let key_bytes: Vec<u8> = if key_mode == "windows-dpapi" {
            let raw = std::fs::read_to_string(&key_path).map_err(|e| e.to_string())?;
            let envelope: Value = serde_json::from_str(&raw).map_err(|_| "Invalid OAuth issuer protected-key format".to_string())?;
            if envelope.get("version").and_then(|v| v.as_i64()) != Some(1)
                || envelope.get("scope").and_then(|v| v.as_str()) != Some("WindowsCurrentUser")
                || envelope.get("scheme").and_then(|v| v.as_str()) != Some("DPAPI-SHA256-v1")
            {
                return Err("Untrusted OAuth issuer protected-key format".to_string());
            }
            let data_b64 = envelope.get("data").and_then(|v| v.as_str()).unwrap_or("");
            if data_b64.len() > 32768 {
                return Err("Untrusted OAuth issuer protected-key format".to_string());
            }
            use base64::{engine::general_purpose::STANDARD, Engine as _};
            let encrypted = STANDARD.decode(data_b64).map_err(|_| "Untrusted OAuth issuer protected-key format".to_string())?;
            dpapi_run("unprotect", &encrypted)?
        } else {
            std::fs::read(&key_path).map_err(|e| e.to_string())?
        };
        if key_bytes.len() != 32 {
            return Err("Invalid OAuth state key".to_string());
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&key_bytes);
        let mut store = OAuthStore::default();
        let mut last_committed_mac: Option<String> = None;
        if has_state {
            safe_state_file(&state_path, 12_000_000)?;
            let raw = std::fs::read_to_string(&state_path).map_err(|e| e.to_string())?;
            let envelope: SnapshotEnvelope = serde_json::from_str(&raw).map_err(|_| "Invalid OAuth snapshot JSON".to_string())?;
            if envelope.version != 1 || !is_hex64(&envelope.mac) {
                return Err("Invalid OAuth snapshot envelope".to_string());
            }
            // Verify MAC over the raw payload bytes as stored (compatible
            // with TS-written snapshots regardless of key ordering).
            let payload_raw = extract_payload_raw(&raw)
                .ok_or_else(|| "Invalid OAuth snapshot envelope".to_string())?;
            let expected = hex_encode(&hmac_sha256(&key, payload_raw.as_bytes()));
            if !constant_time_eq(&expected, &envelope.mac) {
                return Err("Tampered OAuth issuer state; refuse restart".to_string());
            }
            store.restore_snapshot(&envelope.payload, issuer)?;
            last_committed_mac = Some(envelope.mac.clone());
        }
        let mut durable = DurableOAuthStore {
            store,
            key,
            state_path,
            issuer: issuer.to_string(),
            last_committed_mac,
            unusable: false,
        };
        if !has_state {
            durable.flush()?;
        }
        Ok(durable)
    }

    fn sign(&self, payload: &OAuthStateSnapshot) -> String {
        let text = serde_json::to_string(payload).unwrap_or_default();
        hex_encode(&hmac_sha256(&self.key, text.as_bytes()))
    }

    fn assert_usable(&self) -> Result<(), String> {
        if self.unusable {
            return Err("OAuth owner persistence failed: issuer locked until operator review".to_string());
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<(), String> {
        self.assert_usable()?;
        let result = self.flush_inner();
        if result.is_err() {
            self.unusable = true;
        }
        result
    }

    fn flush_inner(&mut self) -> Result<(), String> {
        let snapshot = self.store.export_snapshot(&self.issuer);
        let mac = self.sign(&snapshot);
        let envelope = SnapshotEnvelope {
            version: 1,
            payload: snapshot,
            mac: mac.clone(),
        };
        let text = serde_json::to_string(&envelope).unwrap_or_default();
        let tmp = self.state_path.with_extension(format!("json.{}.{}.tmp", std::process::id(), hex_encode(&rand_bytes(8))));
        let lock_path = self.state_path.with_extension("json.writer-lock");
        let mut lock_file = {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&lock_path) {
                Ok(f) => f,
                Err(e) => return Err(format!("OAuth writer lock unavailable: {e}")),
            }
        };
        let outcome: Result<(), String> = (|| {
            if self.state_path.exists() {
                safe_state_file(&self.state_path, 12_000_000)?;
                let Some(expected_mac) = &self.last_committed_mac else {
                    return Err("OAuth state appeared after issuer initialization".to_string());
                };
                let raw = std::fs::read_to_string(&self.state_path).map_err(|e| e.to_string())?;
                let existing: SnapshotEnvelope = serde_json::from_str(&raw).map_err(|_| "Unreadable OAuth writer state".to_string())?;
                if existing.version != 1 || existing.mac != *expected_mac {
                    return Err("Stale OAuth writer: issuer state changed".to_string());
                }
                let raw_payload = extract_payload_raw(&raw)
                    .ok_or_else(|| "OAuth state integrity mismatch; refusal to overwrite".to_string())?;
                let computed = hex_encode(&hmac_sha256(&self.key, raw_payload.as_bytes()));
                if !constant_time_eq(&computed, &existing.mac) {
                    return Err("OAuth state integrity mismatch; refusal to overwrite".to_string());
                }
            } else if self.last_committed_mac.is_some() {
                return Err("OAuth state disappeared after issuer initialization".to_string());
            }
            {
                let mut opts = std::fs::OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
                f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
                f.sync_all().map_err(|e| e.to_string())?;
            }
            std::fs::rename(&tmp, &self.state_path).map_err(|e| e.to_string())?;
            Ok(())
        })();
        let _ = std::fs::remove_file(&tmp);
        let _ = lock_file.flush();
        drop(lock_file);
        let _ = std::fs::remove_file(&lock_path);
        outcome?;
        self.last_committed_mac = Some(mac);
        Ok(())
    }

    pub fn store(&self) -> &OAuthStore {
        &self.store
    }

    pub fn is_usable(&self) -> bool {
        !self.unusable
    }

    pub fn register_client(&mut self, client_id: &str, redirect_uris: Vec<String>, client_name: Option<String>) -> Result<RegisteredClient, String> {
        self.assert_usable()?;
        let client = self.store.register_client(client_id, redirect_uris, client_name, None, None, None)?;
        self.flush()?;
        Ok(client)
    }

    pub fn create_authorization_request(
        &mut self,
        client_id: &str,
        redirect_uri: &str,
        code_challenge: &str,
        code_challenge_method: &str,
        scope: Vec<String>,
        state: &str,
        resource: Option<String>,
    ) -> Result<PendingAuthorizationRequest, String> {
        self.assert_usable()?;
        let req = self.store.create_authorization_request(client_id, redirect_uri, code_challenge, code_challenge_method, scope, state, resource)?;
        self.flush()?;
        Ok(req)
    }

    pub fn get_authorization_request(&self, request_id: &str) -> Option<PendingAuthorizationRequest> {
        self.store.get_authorization_request(request_id).cloned()
    }

    pub fn get_client(&self, client_id: &str) -> Option<RegisteredClient> {
        self.store.get_client(client_id).cloned()
    }

    pub fn approve_authorization_request(&mut self, request_id: &str, approved: bool, owner_connection_name: Option<&str>) -> Result<String, String> {
        self.assert_usable()?;
        // Approve without flushing first: mirror TS (flush after mutation).
        let code = self.store.approve_authorization_request(request_id, approved, owner_connection_name)?;
        self.flush()?;
        Ok(code)
    }

    pub fn exchange_code(
        &mut self,
        code: &str,
        client_id: &str,
        redirect_uri: &str,
        code_verifier: &str,
        resource: Option<&str>,
    ) -> Result<(String, String, Vec<String>, Option<String>), String> {
        self.assert_usable()?;
        let out = self.store.exchange_code(code, client_id, redirect_uri, code_verifier, resource)?;
        self.flush()?;
        Ok(out)
    }

    pub fn verify_access_token(&self, token: &str, expected_resource: Option<&str>) -> Result<Option<TokenRecord>, String> {
        self.assert_usable()?;
        Ok(self.store.verify_access_token(token, expected_resource))
    }

    pub fn rotate_refresh_token(&mut self, refresh_token: &str, requested_resource: Option<&str>) -> Result<(String, String, Vec<String>, Option<String>), String> {
        self.assert_usable()?;
        let out = self.store.rotate_refresh_token(refresh_token, requested_resource)?;
        self.flush()?;
        Ok(out)
    }

    pub fn cleanup_expired(&mut self) -> Result<usize, String> {
        self.assert_usable()?;
        let n = self.store.cleanup_expired();
        if n > 0 {
            self.flush()?;
        }
        Ok(n)
    }
}

// ---------------------------------------------------------------------------
// Access-setup tickets (in-memory, mirrors mcpOAuthAccessSetup.ts lifecycle)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct AccessSetupTicket {
    pub ticket: String,
    pub request_id: String,
    pub client_id: String,
    pub bootstrap_hash: String,
    pub connection_name: Option<String>,
    pub created_at: i64,
}

#[derive(Default)]
pub struct AccessSetupTickets {
    map: HashMap<String, AccessSetupTicket>,
}

impl AccessSetupTickets {
    fn prune(&mut self, now: i64) {
        self.map.retain(|_, s| now - s.created_at <= ACCESS_SETUP_TTL_MS);
    }

    pub fn create(&mut self, request_id: &str, client_id: &str, bootstrap_hash: &str, connection_name: Option<String>, now: i64) -> Result<AccessSetupTicket, String> {
        if request_id.is_empty() || client_id.is_empty() || !is_hex64(bootstrap_hash) {
            return Err("An access setup ticket requires a pending request, client id and bootstrap hash.".to_string());
        }
        self.prune(now);
        self.map.retain(|_, s| s.request_id != request_id);
        while self.map.len() >= ACCESS_SETUP_MAX_PENDING {
            let oldest = self.map.values().min_by_key(|s| s.created_at).map(|s| s.ticket.clone());
            match oldest {
                Some(t) => {
                    self.map.remove(&t);
                }
                None => break,
            }
        }
        let setup = AccessSetupTicket {
            ticket: format!("setup_{}", hex_encode(&rand_bytes(24))),
            request_id: request_id.to_string(),
            client_id: client_id.to_string(),
            bootstrap_hash: bootstrap_hash.to_lowercase(),
            connection_name,
            created_at: now,
        };
        self.map.insert(setup.ticket.clone(), setup.clone());
        Ok(setup)
    }

    pub fn read(&mut self, ticket: &str, now: i64) -> Option<AccessSetupTicket> {
        if ticket.is_empty() {
            return None;
        }
        self.prune(now);
        self.map.get(ticket).cloned()
    }

    pub fn consume(&mut self, ticket: &str, now: i64) -> Option<AccessSetupTicket> {
        let setup = self.read(ticket, now)?;
        self.map.remove(&setup.ticket);
        Some(setup)
    }
}

// ---------------------------------------------------------------------------
// Audit logging (allow-listed fields only, mirrors mcpOAuthAudit.ts)
// ---------------------------------------------------------------------------

pub fn audit_log(stage: &str, method: &str, status_code: u16, duration_ms: Option<i64>, auth_header: Option<&str>, credential: Option<&str>) {
    const ALLOWED: &[&str] = &[
        "oauth.protected_resource_metadata",
        "oauth.authorization_server_metadata",
        "oauth.client_registration",
        "oauth.authorization_request",
        "oauth.authorization_decision",
        "oauth.access_setup",
        "oauth.token_request",
        "mcp.endpoint_probe",
        "mcp.initialize",
        "mcp.tools_list",
        "mcp.tools_call",
    ];
    if !ALLOWED.contains(&stage) {
        return;
    }
    if !["GET", "POST", "HEAD", "DELETE"].contains(&method) {
        return;
    }
    if !(100..=599).contains(&status_code) {
        return;
    }
    let log_path = crate::host::home_dir().join(".superagent-r").join("mcp-oauth-audit.jsonl");
    let auth_ok = matches!(auth_header, Some("absent") | Some("bearer") | Some("other"));
    let cred_prefix = credential.and_then(|c| {
        if c.is_empty() {
            None
        } else {
            let h = sha256_hex(c);
            if h.len() >= 8 {
                Some(h[..12].to_string())
            } else {
                None
            }
        }
    });
    let mut event = json!({
        "timestamp": chrono::Utc::now().to_rfc3339(),
        "pid": std::process::id(),
        "stage": stage,
        "method": method,
        "statusCode": status_code,
    });
    if let Some(d) = duration_ms {
        event.as_object_mut().unwrap().insert("durationMs".to_string(), json!(d.max(0)));
    }
    if auth_ok {
        event.as_object_mut().unwrap().insert("authHeader".to_string(), json!(auth_header.unwrap()));
    }
    if let Some(prefix) = cred_prefix {
        event.as_object_mut().unwrap().insert("credentialHashPrefix".to_string(), Value::String(prefix));
    }
    let _ = (|| -> Result<(), String> {
        if let Some(dir) = log_path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        // Rotation (single retained generation, mirrors TS).
        if let Ok(meta) = std::fs::metadata(&log_path) {
            if meta.len() >= 5 * 1024 * 1024 {
                let rotated = log_path.with_extension("jsonl.1");
                let _ = std::fs::remove_file(&rotated);
                let _ = std::fs::rename(&log_path, &rotated);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = std::fs::set_permissions(&rotated, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&log_path).map_err(|e| e.to_string())?;
        f.write_all(format!("{}\n", event.to_string()).as_bytes()).map_err(|e| e.to_string())?;
        Ok(())
    })();
}

fn audit_stage_for(method: &str, pathname: &str) -> Option<&'static str> {
    match (method, pathname) {
        ("GET", "/.well-known/oauth-protected-resource") | ("GET", "/.well-known/oauth-protected-resource/mcp") => {
            Some("oauth.protected_resource_metadata")
        }
        ("GET", "/.well-known/oauth-authorization-server") | ("GET", "/.well-known/openid-configuration") => {
            Some("oauth.authorization_server_metadata")
        }
        ("POST", "/oauth/register") => Some("oauth.client_registration"),
        ("GET", "/oauth/authorize") => Some("oauth.authorization_request"),
        ("POST", "/oauth/authorize") => Some("oauth.authorization_decision"),
        ("POST", "/oauth/authorize/setup") => Some("oauth.access_setup"),
        ("POST", "/oauth/token") => Some("oauth.token_request"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

pub struct OAuthRouteConfig {
    pub public_base_url: String,
}

pub struct OAuthService {
    pub store: DurableOAuthStore,
    pub tickets: AccessSetupTickets,
    pub bootstrap_hash: Arc<std::sync::Mutex<String>>,
}

impl OAuthService {
    pub fn new(store: DurableOAuthStore, bootstrap_hash: String) -> Self {
        OAuthService {
            store,
            tickets: AccessSetupTickets::default(),
            bootstrap_hash: Arc::new(std::sync::Mutex::new(bootstrap_hash)),
        }
    }

    pub fn rotate_bootstrap(&self) -> (String, String) {
        let code = random_token();
        let hash = sha256_hex(&code);
        *self.bootstrap_hash.lock().unwrap() = hash.clone();
        (code, hash)
    }

    pub fn consume_bootstrap(&self, used_hash: &str) {
        let mut current = self.bootstrap_hash.lock().unwrap();
        if *current == used_hash {
            *current = DISABLED_BOOTSTRAP_HASH.to_string();
        }
    }
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn scope_chips(scopes: &[String]) -> String {
    scopes
        .iter()
        .map(|s| {
            let (cls, label) = if s.contains("admin") {
                ("admin", "Admin grants")
            } else if s.contains("write") {
                ("write", "Workspace write")
            } else {
                ("read", "Safe tools")
            };
            format!(
                "<span class=\"scope-chip {}\"><code>{}</code><small>{}</small></span>",
                escape_html(cls),
                escape_html(s),
                escape_html(label)
            )
        })
        .collect()
}

fn consent_page(req: &PendingAuthorizationRequest, include_access_setup: bool) -> String {
    let is_privileged = req.scope.iter().any(|s| s.contains("admin"));
    let privileged_block = if is_privileged {
        "<div class=\"alert-privileged\" role=\"alert\"><p><strong>Privileged request:</strong> administrative scope allows changes to project registration and access grants. Approve only a trusted client.</p></div>"
    } else {
        ""
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Approve MCP access // SuperAgent</title>
  <style>body{{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:2rem}}.card{{max-width:640px;margin:auto;background:#1b1b1f;border:1px solid #333;border-radius:12px;padding:2rem}}.scope-chip{{display:inline-block;border:1px solid #444;border-radius:999px;padding:.2rem .6rem;margin:.15rem}}input{{width:100%;padding:.6rem;margin:.4rem 0;background:#000;color:#eee;border:1px solid #444;border-radius:8px}}button{{padding:.6rem 1.2rem;border-radius:8px}}</style>
</head>
<body>
  <div class="card">
    <div class="card-header">
      <h1>Approve MCP tunnel access</h1>
      <p class="subtitle">Client <b>{}</b> requests MCP access with scopes: <b>{}</b>.</p>
    </div>
    <div class="card-body">
      <div class="meta-card">
        <div class="meta-row"><span class="meta-label">Requesting Client</span> <span class="meta-val mono"><b>{}</b></span></div>
        <div class="meta-row"><span class="meta-label">Redirect URI</span> <span class="meta-val mono"><p>Redirect: <code>{}</code></p></span></div>
        <div class="meta-row"><span class="meta-label">Requested Scopes</span> <div class="scopes-container">{}</div></div>
      </div>
      {}
      <form method="post" action="/oauth/authorize">
        <input type="hidden" name="request_id" value="{}">
        <div class="form-group">
          <label for="connection_name" class="form-label">Connection name / Nama koneksi</label>
          <input type="text" id="connection_name" name="connection_name" maxlength="64" autocomplete="off">
        </div>
        <div class="form-group">
          <label for="bootstrap_code" class="form-label">One-time bootstrap code (printed at tunnel startup):</label>
          <input type="password" id="bootstrap_code" name="bootstrap_code" autocomplete="off" required autofocus>
        </div>
        {}
        <div class="actions">
          <button type="submit" name="decision" value="approve" class="btn btn-approve">Approve</button>
          <button type="submit" name="decision" value="deny" formnovalidate class="btn btn-deny">Deny</button>
        </div>
      </form>
    </div>
  </div>
</body>
</html>"#,
        escape_html(&req.client_id),
        escape_html(&req.scope.join(" ")),
        escape_html(&req.client_id),
        escape_html(&req.redirect_uri),
        scope_chips(&req.scope),
        privileged_block,
        escape_html(&req.request_id),
        if include_access_setup { "<input type=\"hidden\" name=\"setup\" value=\"1\">" } else { "" },
    )
}

fn access_setup_page(ticket: &str, client_id: &str, connection_name: Option<&str>, error: Option<&str>) -> String {
    let error_block = match error {
        Some(e) => format!("<p role=\"alert\">{}</p>", escape_html(e)),
        None => String::new(),
    };
    let name_line = match connection_name {
        Some(n) => format!("<p>Connection name: <b>{}</b></p>", escape_html(n)),
        None => String::new(),
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>MCP access setup // SuperAgent</title>
  <style>body{{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:2rem}}.card{{max-width:640px;margin:auto;background:#1b1b1f;border:1px solid #333;border-radius:12px;padding:2rem}}button{{padding:.6rem 1.2rem;border-radius:8px;margin-right:.5rem}}</style>
</head>
<body>
  <div class="card">
    <h1>Project access setup</h1>
    <p>Client <b>{}</b> verified its bootstrap code. Choose project grants before the authorization code is issued.</p>
    {}
    {}
    <p>No registered projects are available in this native gateway tranche; continue to issue the authorization code.</p>
    <form method="post" action="/oauth/authorize/setup">
      <input type="hidden" name="ticket" value="{}">
      <div class="actions">
        <button type="submit" name="decision" value="apply">Apply &amp; continue</button>
        <button type="submit" name="decision" value="skip">Skip &amp; continue</button>
        <button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </div>
</body>
</html>"#,
        escape_html(client_id),
        name_line,
        error_block,
        escape_html(ticket),
    )
}

fn parse_form(body: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for part in body.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            out.insert(
                url_decode(k),
                url_decode(v),
            );
        }
    }
    out
}

fn parse_form_all(body: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for part in body.split('&') {
        if let Some((k, v)) = part.split_once('=') {
            out.entry(url_decode(k)).or_default().push(url_decode(v));
        }
    }
    out
}

pub(crate) fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

pub(crate) fn url_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn json_reply(status: u16, body: Value) -> (u16, Vec<(String, String)>, String) {
    (
        status,
        vec![("Content-Type".to_string(), "application/json".to_string())],
        body.to_string(),
    )
}

fn html_reply(status: u16, body: String) -> (u16, Vec<(String, String)>, String) {
    (
        status,
        vec![("Content-Type".to_string(), "text/html; charset=utf-8".to_string())],
        body,
    )
}

pub fn generate_bootstrap_code() -> (String, String) {
    let code = random_token();
    let hash = sha256_hex(&code);
    (code, hash)
}

/// Handle one OAuth/well-known request. Returns None when the route is
/// not an OAuth route handled here (caller falls through to /mcp).
#[allow(clippy::too_many_arguments)]
pub fn handle_oauth_route(
    method: &str,
    pathname: &str,
    query: &str,
    headers: &[(String, String)],
    body: &[u8],
    service: &Arc<std::sync::Mutex<OAuthService>>,
    public_base_url: &str,
    started: Instant,
) -> Option<(u16, Vec<(String, String)>, String)> {
    let stage = audit_stage_for(method, pathname);
    let result = handle_oauth_route_inner(method, pathname, query, headers, body, service, public_base_url);
    if let (Some(result), Some(stage_name)) = (&result, stage) {
        audit_log(
            stage_name,
            method,
            result.0,
            Some(started.elapsed().as_millis() as i64),
            Some(match headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("authorization")) {
                true => "bearer",
                false => "absent",
            }),
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
                .map(|(_, v)| v.trim_start_matches("Bearer ").trim().to_string())
                .as_deref(),
        );
    }
    result
}

fn handle_oauth_route_inner(
    method: &str,
    pathname: &str,
    query: &str,
    headers: &[(String, String)],
    body: &[u8],
    service: &Arc<std::sync::Mutex<OAuthService>>,
    public_base_url: &str,
) -> Option<(u16, Vec<(String, String)>, String)> {
    let base = public_base_url.trim_end_matches('/');
    let query_params = parse_form(query);
    let content_type = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();

    // RFC 9728 protected-resource metadata (public)
    if method == "GET" && (pathname == "/.well-known/oauth-protected-resource" || pathname == "/.well-known/oauth-protected-resource/mcp") {
        return Some(json_reply(
            200,
            json!({
                "resource": format!("{base}/mcp"),
                "authorization_servers": [base],
                "scopes_supported": OAUTH_SCOPES,
                "bearer_methods_supported": ["header"],
            }),
        ));
    }

    // RFC 8414 authorization-server metadata / OIDC discovery (public)
    if method == "GET" && (pathname == "/.well-known/oauth-authorization-server" || pathname == "/.well-known/openid-configuration") {
        return Some(json_reply(
            200,
            json!({
                "issuer": base,
                "authorization_endpoint": format!("{base}/oauth/authorize"),
                "token_endpoint": format!("{base}/oauth/token"),
                "registration_endpoint": format!("{base}/oauth/register"),
                "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"],
                "code_challenge_methods_supported": ["S256"],
                "scopes_supported": OAUTH_SCOPES,
                "token_endpoint_auth_methods_supported": ["none"],
                "resource_indicators_supported": true,
            }),
        ));
    }

    // RFC 7591 dynamic client registration (public)
    if method == "POST" && pathname == "/oauth/register" {
        let body_text = String::from_utf8_lossy(body).to_string();
        let params: Value = if content_type.contains("application/json") {
            match serde_json::from_str(&body_text) {
                Ok(v) => v,
                Err(_) => return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "unreadable registration body" }))),
            }
        } else {
            Value::Object(parse_form(&body_text).into_iter().map(|(k, v)| (k, Value::String(v))).collect())
        };
        let redirect_uris: Vec<String> = match params.get("redirect_uris") {
            Some(Value::Array(arr)) => arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect(),
            Some(Value::String(s)) => vec![s.clone()],
            _ => Vec::new(),
        };
        if redirect_uris.is_empty() {
            return Some(json_reply(400, json!({ "error": "invalid_redirect_uri", "error_description": "redirect_uris array is required" })));
        }
        if redirect_uris.len() > 16 || redirect_uris.iter().any(|r| !is_allowed_oauth_redirect_uri(r)) {
            return Some(json_reply(400, json!({ "error": "invalid_redirect_uri", "error_description": "redirect_uris must be https or exact http loopback URIs without fragments" })));
        }
        let client_id = params
            .get("client_id")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("client_{}", random_token()));
        let client_name = params
            .get("client_name")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| client_id.clone());
        let mut svc = service.lock().unwrap();
        return match svc.store.register_client(&client_id, redirect_uris.clone(), Some(client_name.clone())) {
            Ok(_) => {
                let (status, hdrs, resp) = json_reply(
                    201,
                    json!({
                        "client_id": client_id,
                        "client_name": client_name,
                        "redirect_uris": redirect_uris,
                        "grant_types": ["authorization_code", "refresh_token"],
                        "response_types": ["code"],
                        "token_endpoint_auth_method": "none",
                    }),
                );
                let mut hdrs = hdrs;
                hdrs.push(("Cache-Control".to_string(), "no-store".to_string()));
                hdrs.push(("Pragma".to_string(), "no-cache".to_string()));
                Some((status, hdrs, resp))
            }
            Err(e) => Some(json_reply(400, json!({ "error": "invalid_client_metadata", "error_description": e }))),
        };
    }

    // Authorization endpoint: consent page
    if method == "GET" && pathname == "/oauth/authorize" {
        let client_id = query_params.get("client_id").cloned().unwrap_or_default();
        let redirect_uri = query_params.get("redirect_uri").cloned().unwrap_or_default();
        let code_challenge = query_params.get("code_challenge").cloned().unwrap_or_default();
        let code_challenge_method = query_params.get("code_challenge_method").cloned().unwrap_or_default();
        let state = query_params.get("state").cloned().unwrap_or_default();
        let scope_param = query_params.get("scope").cloned().unwrap_or_else(|| "mcp:tools".to_string());
        let scope: Vec<String> = scope_param.split_whitespace().filter(|s| !s.is_empty()).map(|s| s.to_string()).collect();
        if scope.iter().any(|s| !OAUTH_SCOPES.contains(&s.as_str())) {
            return Some(json_reply(400, json!({ "error": "invalid_scope", "error_description": "requested scope is not supported" })));
        }
        if scope.contains(&"mcp:tools:admin".to_string()) && !scope.contains(&"mcp:tools:write".to_string()) {
            return Some(json_reply(400, json!({ "error": "invalid_scope", "error_description": "mcp:tools:admin requires mcp:tools:write" })));
        }
        if client_id.is_empty() || redirect_uri.is_empty() || code_challenge.is_empty() {
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "client_id, redirect_uri, and code_challenge are required" })));
        }
        if !is_allowed_oauth_redirect_uri(&redirect_uri) {
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "redirect_uri must be https or exact http loopback without fragments" })));
        }
        let requested_resource = query_params.get("resource").cloned();
        let canonical_resource = format!("{base}/mcp");
        if let Some(res) = &requested_resource {
            if res.contains('#') || !res.contains("://") {
                let desc = if res.contains('#') {
                    "resource URI must not contain a fragment"
                } else {
                    "resource must be a valid absolute URI"
                };
                return Some(json_reply(400, json!({ "error": "invalid_target", "error_description": desc })));
            }
            if res.trim_end_matches('/') != canonical_resource.trim_end_matches('/') && res.trim_end_matches('/') != base.trim_end_matches('/') {
                return Some(json_reply(400, json!({ "error": "invalid_target", "error_description": "requested resource is not supported by this server" })));
            }
        }
        let mut svc = service.lock().unwrap();
        if svc.store.get_client(&client_id).is_none() {
            if let Err(e) = svc.store.register_client(&client_id, vec![redirect_uri.clone()], None) {
                return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": e })));
            }
        }
        return match svc.store.create_authorization_request(
            &client_id,
            &redirect_uri,
            &code_challenge,
            &code_challenge_method,
            scope,
            &state,
            Some(requested_resource.unwrap_or_else(|| canonical_resource.clone())),
        ) {
            Ok(pending) => Some(html_reply(200, consent_page(&pending, true))),
            Err(e) => Some(json_reply(400, json!({ "error": "invalid_request", "error_description": e }))),
        };
    }

    // Authorization endpoint: owner approve/deny
    if method == "POST" && pathname == "/oauth/authorize" {
        let form = parse_form(&String::from_utf8_lossy(body));
        let request_id = form.get("request_id").cloned().unwrap_or_default();
        let pending = {
            let svc = service.lock().unwrap();
            svc.store.get_authorization_request(&request_id).clone()
        };
        let Some(pending) = pending else {
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "unknown or expired authorization request" })));
        };
        let decision = form.get("decision").cloned().unwrap_or_default().to_lowercase();
        if decision == "deny" {
            let mut svc = service.lock().unwrap();
            let _ = svc.store.approve_authorization_request(&request_id, false, None);
            return Some(json_reply(400, json!({ "error": "access_denied", "error_description": "owner denied the authorization request" })));
        }
        let provided_code = form.get("bootstrap_code").cloned().unwrap_or_default();
        let provided_hash = sha256_hex(&provided_code);
        let expected_hash = service.lock().unwrap().bootstrap_hash.lock().unwrap().clone();
        if !constant_time_eq(&provided_hash, &expected_hash) {
            return Some(json_reply(403, json!({ "error": "access_denied", "error_description": "invalid bootstrap approval code" })));
        }
        if form.get("setup").map(|s| s == "1").unwrap_or(false) {
            // Native tranche: access-setup provider present but projectless.
            let connection_name = form.get("connection_name").cloned();
            let clean_name = sanitize_owner_connection_name(connection_name.as_deref()).ok().flatten();
            let mut svc = service.lock().unwrap();
            let ticket = match svc.tickets.create(&pending.request_id, &pending.client_id, &provided_hash, clean_name, now_ms_i64()) {
                Ok(t) => t,
                Err(e) => return Some(json_reply(500, json!({ "error": "server_error", "error_description": e }))),
            };
            return Some(html_reply(
                200,
                access_setup_page(&ticket.ticket, &pending.client_id, ticket.connection_name.as_deref(), None),
            ));
        }
        let approved = decision == "approve" || form.contains_key("bootstrap_code");
        let mut svc = service.lock().unwrap();
        let result = svc.store.approve_authorization_request(&request_id, approved, form.get("connection_name").map(|s| s.as_str()));
        return match result {
            Ok(code) => {
                svc.consume_bootstrap(&provided_hash);
                let mut redirect = pending.redirect_uri.clone();
                let sep = if redirect.contains('?') { '&' } else { '?' };
                redirect.push_str(&format!("{sep}code={}", url_encode(&code)));
                if !pending.state.is_empty() {
                    redirect.push_str(&format!("&state={}", url_encode(&pending.state)));
                }
                Some((302, vec![("Location".to_string(), redirect)], String::new()))
            }
            Err(e) => Some(json_reply(400, json!({ "error": "access_denied", "error_description": e }))),
        };
    }

    // Access setup completion
    if method == "POST" && pathname == "/oauth/authorize/setup" {
        let all = parse_form_all(&String::from_utf8_lossy(body));
        let first = |k: &str| all.get(k).and_then(|v| v.first()).cloned().unwrap_or_default();
        let mut svc = service.lock().unwrap();
        let setup = svc.tickets.read(&first("ticket"), now_ms_i64());
        let Some(setup) = setup else {
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "unknown or expired access setup ticket" })));
        };
        let pending = svc.store.get_authorization_request(&setup.request_id).clone();
        let Some(pending) = pending else {
            svc.tickets.consume(&setup.ticket, now_ms_i64());
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "the authorization request expired before access setup completed" })));
        };
        let decision = first("decision").to_lowercase();
        if decision == "deny" {
            svc.tickets.consume(&setup.ticket, now_ms_i64());
            let hash = setup.bootstrap_hash.clone();
            svc.consume_bootstrap(&hash);
            let _ = svc.store.approve_authorization_request(&pending.request_id, false, None);
            return Some(json_reply(400, json!({ "error": "access_denied", "error_description": "owner denied the authorization request" })));
        }
        if decision != "apply" && decision != "skip" {
            return Some(json_reply(400, json!({ "error": "invalid_request", "error_description": "decision must be apply, skip, or deny" })));
        }
        // Native tranche provider has no registered projects; selected
        // project ids are unknown and rejected like TS provider misses.
        let selected_projects = all.get("project").cloned().unwrap_or_default();
        if !selected_projects.is_empty() {
            return Some(html_reply(
                400,
                access_setup_page(&setup.ticket, &pending.client_id, setup.connection_name.as_deref(), Some("Unknown project.")),
            ));
        }
        let result = svc.store.approve_authorization_request(&pending.request_id, true, setup.connection_name.as_deref());
        return match result {
            Ok(code) => {
                svc.tickets.consume(&setup.ticket, now_ms_i64());
                let hash = setup.bootstrap_hash.clone();
                svc.consume_bootstrap(&hash);
                let mut redirect = pending.redirect_uri.clone();
                let sep = if redirect.contains('?') { '&' } else { '?' };
                redirect.push_str(&format!("{sep}code={}", url_encode(&code)));
                if !pending.state.is_empty() {
                    redirect.push_str(&format!("&state={}", url_encode(&pending.state)));
                }
                Some((302, vec![("Location".to_string(), redirect)], String::new()))
            }
            Err(e) => Some(json_reply(400, json!({ "error": "access_denied", "error_description": e }))),
        };
    }

    // Token endpoint
    if method == "POST" && pathname == "/oauth/token" {
        let body_text = String::from_utf8_lossy(body).to_string();
        let params: HashMap<String, String> = if content_type.contains("application/json") {
            match serde_json::from_str::<Value>(&body_text) {
                Ok(Value::Object(map)) => map
                    .into_iter()
                    .map(|(k, v)| (k, v.as_str().unwrap_or("").to_string()))
                    .collect(),
                _ => HashMap::new(),
            }
        } else {
            parse_form(&body_text)
        };
        let grant_type = params.get("grant_type").cloned().unwrap_or_default();
        let mut svc = service.lock().unwrap();
        if grant_type == "authorization_code" {
            let result = svc.store.exchange_code(
                params.get("code").map(|s| s.as_str()).unwrap_or(""),
                params.get("client_id").map(|s| s.as_str()).unwrap_or(""),
                params.get("redirect_uri").map(|s| s.as_str()).unwrap_or(""),
                params.get("code_verifier").map(|s| s.as_str()).unwrap_or(""),
                params.get("resource").map(|s| s.as_str()),
            );
            return Some(match result {
                Ok((access_token, refresh_token, scope, resource)) => {
                    let mut payload = json!({
                        "access_token": access_token,
                        "token_type": "Bearer",
                        "expires_in": 3600,
                        "refresh_token": refresh_token,
                        "scope": scope.join(" "),
                    });
                    if let Some(res) = resource {
                        payload.as_object_mut().unwrap().insert("resource".to_string(), Value::String(res));
                    }
                    let mut hdrs = vec![("Content-Type".to_string(), "application/json".to_string())];
                    hdrs.push(("Cache-Control".to_string(), "no-store".to_string()));
                    hdrs.push(("Pragma".to_string(), "no-cache".to_string()));
                    (200, hdrs, payload.to_string())
                }
                Err(e) => {
                    let err_name = if e.contains("resource mismatch") { "invalid_target" } else { "invalid_grant" };
                    json_reply(400, json!({ "error": err_name, "error_description": e }))
                }
            });
        }
        if grant_type == "refresh_token" {
            let result = svc.store.rotate_refresh_token(
                params.get("refresh_token").map(|s| s.as_str()).unwrap_or(""),
                params.get("resource").map(|s| s.as_str()),
            );
            return Some(match result {
                Ok((access_token, refresh_token, scope, resource)) => {
                    let mut payload = json!({
                        "access_token": access_token,
                        "token_type": "Bearer",
                        "expires_in": 3600,
                        "refresh_token": refresh_token,
                        "scope": scope.join(" "),
                    });
                    if let Some(res) = resource {
                        payload.as_object_mut().unwrap().insert("resource".to_string(), Value::String(res));
                    }
                    let mut hdrs = vec![("Content-Type".to_string(), "application/json".to_string())];
                    hdrs.push(("Cache-Control".to_string(), "no-store".to_string()));
                    hdrs.push(("Pragma".to_string(), "no-cache".to_string()));
                    (200, hdrs, payload.to_string())
                }
                Err(e) => {
                    let err_name = if e.contains("resource mismatch") { "invalid_target" } else { "invalid_grant" };
                    json_reply(400, json!({ "error": err_name, "error_description": e }))
                }
            });
        }
        return Some(json_reply(400, json!({ "error": "unsupported_grant_type", "error_description": "grant_type must be authorization_code or refresh_token" })));
    }

    None
}
