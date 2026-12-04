use crate::auth::{b64url_encode, random_bytes, sha256};
use axum::http::{header, HeaderMap, HeaderValue};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

const DEPLOY_CONFIG_FILE: &str = ".minilang-deploy.json";
const API_KEY_PREFIX: &str = "mlk_";

fn default_true() -> bool {
    true
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppKind {
    Ui,
    Api,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppVisibility {
    Public,
    ApiKey,
    Private,
}

impl Default for AppVisibility {
    fn default() -> Self {
        AppVisibility::Private
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeployedApp {
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub kind: AppKind,
    pub target: String,
    #[serde(default)]
    pub visibility: AppVisibility,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub hide_workbench_chrome: bool,
    #[serde(default)]
    pub allowed_scripts: Vec<String>,
    #[serde(default)]
    pub allowed_services: Vec<String>,
    #[serde(default)]
    pub allow_get_invoke: bool,
    #[serde(default)]
    pub cors_origins: Vec<String>,
    #[serde(default)]
    pub function: Option<String>,
    #[serde(default)]
    pub rate_limit_per_min: Option<u32>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub hit_count: u64,
    #[serde(default)]
    pub last_accessed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PublicAppSummary {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub kind: AppKind,
    pub url: String,
    pub allow_get_invoke: bool,
}

#[derive(Debug, Deserialize)]
pub struct CreateAppRequest {
    pub slug: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub kind: AppKind,
    pub target: String,
    #[serde(default)]
    pub visibility: AppVisibility,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub hide_workbench_chrome: bool,
    #[serde(default)]
    pub allowed_scripts: Vec<String>,
    #[serde(default)]
    pub allowed_services: Vec<String>,
    #[serde(default)]
    pub allow_get_invoke: bool,
    #[serde(default)]
    pub cors_origins: Vec<String>,
    #[serde(default)]
    pub function: Option<String>,
    #[serde(default)]
    pub rate_limit_per_min: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateAppRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub kind: Option<AppKind>,
    pub target: Option<String>,
    pub visibility: Option<AppVisibility>,
    pub enabled: Option<bool>,
    pub hide_workbench_chrome: Option<bool>,
    pub allowed_scripts: Option<Vec<String>>,
    pub allowed_services: Option<Vec<String>>,
    pub allow_get_invoke: Option<bool>,
    pub cors_origins: Option<Vec<String>>,
    pub function: Option<Option<String>>,
    pub rate_limit_per_min: Option<Option<u32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ApiKeyRecord {
    id: String,
    name: String,
    key_prefix: String,
    key_hash: String,
    scopes: Vec<String>,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    expires_at: Option<String>,
    created_at: String,
    #[serde(default)]
    last_used_at: Option<String>,
    #[serde(default)]
    use_count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApiKeyMeta {
    pub id: String,
    pub name: String,
    pub key_prefix: String,
    pub scopes: Vec<String>,
    pub enabled: bool,
    pub expired: bool,
    pub expires_at: Option<String>,
    pub created_at: String,
    pub last_used_at: Option<String>,
    pub use_count: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreatedApiKey {
    pub key: String,
    pub meta: ApiKeyMeta,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthenticatedApiKey {
    pub id: String,
    pub name: String,
    pub key_prefix: String,
    pub scopes: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateApiKeyRequest {
    pub name: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub expires_in_days: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct DeployStoreFile {
    #[serde(default)]
    apps: Vec<DeployedApp>,
    #[serde(default)]
    api_keys: Vec<ApiKeyRecord>,
}

#[derive(Debug, Clone)]
pub enum AccessAction {
    PublicCatalog,
    AppRoute { slug: String },
    UiFile { rel_path: String },
    InvokeScript { rel_path: String },
    InvokeRoot,
    ServiceClient { service_name: String },
    FilesRead,
    WorkbenchAdmin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiKeyVerifyError {
    Invalid,
    Revoked,
    Expired,
}

pub struct DeployManager {
    store_path: PathBuf,
    state: RwLock<DeployStoreFile>,
    /// Sliding 60-second rate-limit windows keyed by (slug, client_ip)
    rate_windows: RwLock<HashMap<(String, String), Vec<i64>>>,
}

impl DeployManager {
    pub fn open(workspace_root: &Path) -> Self {
        let store_path = workspace_root.join(DEPLOY_CONFIG_FILE);
        let state = if store_path.exists() {
            fs::read_to_string(&store_path)
                .ok()
                .and_then(|s| serde_json::from_str::<DeployStoreFile>(&s).ok())
                .unwrap_or_default()
        } else {
            DeployStoreFile::default()
        };
        Self {
            store_path,
            state: RwLock::new(state),
            rate_windows: RwLock::new(HashMap::new()),
        }
    }

    fn persist_locked(&self, data: &DeployStoreFile) -> Result<(), String> {
        let json = serde_json::to_string_pretty(data)
            .map_err(|e| format!("Failed to serialize deploy config: {}", e))?;
        let tmp = self.store_path.with_extension("json.tmp");
        fs::write(&tmp, &json)
            .map_err(|e| format!("Failed to write deploy config: {}", e))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.store_path)
            .map_err(|e| format!("Failed to commit deploy config: {}", e))?;
        Ok(())
    }

    // --- Apps CRUD ---

    pub fn list_apps(&self) -> Vec<DeployedApp> {
        let guard = self.state.read().unwrap();
        let mut apps = guard.apps.clone();
        apps.sort_by(|a, b| a.slug.cmp(&b.slug));
        apps
    }

    pub fn list_public_apps(&self) -> Vec<PublicAppSummary> {
        let guard = self.state.read().unwrap();
        let mut out: Vec<PublicAppSummary> = guard
            .apps
            .iter()
            .filter(|a| a.enabled && a.visibility == AppVisibility::Public)
            .map(|a| PublicAppSummary {
                slug: a.slug.clone(),
                name: a.name.clone(),
                description: a.description.clone(),
                kind: a.kind,
                url: format!("/apps/{}", a.slug),
                allow_get_invoke: a.allow_get_invoke,
            })
            .collect();
        out.sort_by(|a, b| a.slug.cmp(&b.slug));
        out
    }

    pub fn get_app(&self, slug: &str) -> Option<DeployedApp> {
        let clean = slug.trim().to_lowercase();
        let guard = self.state.read().unwrap();
        guard.apps.iter().find(|a| a.slug == clean).cloned()
    }

    pub fn create_app(&self, req: CreateAppRequest) -> Result<DeployedApp, String> {
        let slug = validate_slug(&req.slug)?;
        let target = normalize_rel_path(&req.target)?;
        let allowed_scripts = normalize_path_list(req.allowed_scripts)?;
        let allowed_services = normalize_name_list(req.allowed_services);
        let cors_origins = normalize_origin_list(req.cors_origins);
        let name = req
            .name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| slug.clone());
        let description = req.description.unwrap_or_default().trim().to_string();
        let function = req
            .function
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let rate_limit_per_min = req.rate_limit_per_min.filter(|&n| n > 0);
        let now = Utc::now().to_rfc3339();

        let app = DeployedApp {
            slug: slug.clone(),
            name,
            description,
            kind: req.kind,
            target,
            visibility: req.visibility,
            enabled: req.enabled,
            hide_workbench_chrome: req.hide_workbench_chrome,
            allowed_scripts,
            allowed_services,
            allow_get_invoke: req.allow_get_invoke,
            cors_origins,
            function,
            rate_limit_per_min,
            created_at: now.clone(),
            updated_at: now,
            hit_count: 0,
            last_accessed_at: None,
        };

        let mut guard = self.state.write().unwrap();
        if guard.apps.iter().any(|a| a.slug == slug) {
            return Err(format!("App slug '{}' already exists", slug));
        }
        guard.apps.push(app.clone());
        self.persist_locked(&guard)?;
        Ok(app)
    }

    pub fn update_app(&self, slug: &str, req: UpdateAppRequest) -> Result<DeployedApp, String> {
        let clean = slug.trim().to_lowercase();
        let mut guard = self.state.write().unwrap();
        let idx = guard
            .apps
            .iter()
            .position(|a| a.slug == clean)
            .ok_or_else(|| format!("App '{}' not found", clean))?;

        let mut updated = guard.apps[idx].clone();
        if let Some(name) = req.name {
            let trimmed = name.trim().to_string();
            if !trimmed.is_empty() {
                updated.name = trimmed;
            }
        }
        if let Some(desc) = req.description {
            updated.description = desc.trim().to_string();
        }
        if let Some(kind) = req.kind {
            updated.kind = kind;
        }
        if let Some(target) = req.target {
            updated.target = normalize_rel_path(&target)?;
        }
        if let Some(vis) = req.visibility {
            updated.visibility = vis;
        }
        if let Some(en) = req.enabled {
            updated.enabled = en;
        }
        if let Some(hide) = req.hide_workbench_chrome {
            updated.hide_workbench_chrome = hide;
        }
        if let Some(scripts) = req.allowed_scripts {
            updated.allowed_scripts = normalize_path_list(scripts)?;
        }
        if let Some(services) = req.allowed_services {
            updated.allowed_services = normalize_name_list(services);
        }
        if let Some(allow_get) = req.allow_get_invoke {
            updated.allow_get_invoke = allow_get;
        }
        if let Some(origins) = req.cors_origins {
            updated.cors_origins = normalize_origin_list(origins);
        }
        if let Some(fn_opt) = req.function {
            updated.function = fn_opt
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if let Some(rl_opt) = req.rate_limit_per_min {
            updated.rate_limit_per_min = rl_opt.filter(|&n| n > 0);
        }
        updated.updated_at = Utc::now().to_rfc3339();

        guard.apps[idx] = updated.clone();
        self.persist_locked(&guard)?;
        Ok(updated)
    }

    pub fn toggle_app(&self, slug: &str) -> Result<DeployedApp, String> {
        let clean = slug.trim().to_lowercase();
        let mut guard = self.state.write().unwrap();
        let idx = guard
            .apps
            .iter()
            .position(|a| a.slug == clean)
            .ok_or_else(|| format!("App '{}' not found", clean))?;
        guard.apps[idx].enabled = !guard.apps[idx].enabled;
        guard.apps[idx].updated_at = Utc::now().to_rfc3339();
        let app = guard.apps[idx].clone();
        self.persist_locked(&guard)?;
        Ok(app)
    }

    pub fn delete_app(&self, slug: &str) -> Result<bool, String> {
        let clean = slug.trim().to_lowercase();
        let mut guard = self.state.write().unwrap();
        let before = guard.apps.len();
        guard.apps.retain(|a| a.slug != clean);
        let removed = guard.apps.len() < before;
        if removed {
            self.persist_locked(&guard)?;
        }
        Ok(removed)
    }

    pub fn record_app_hit(&self, slug: &str) {
        let clean = slug.trim().to_lowercase();
        let mut guard = self.state.write().unwrap();
        if let Some(app) = guard.apps.iter_mut().find(|a| a.slug == clean) {
            app.hit_count = app.hit_count.saturating_add(1);
            app.last_accessed_at = Some(Utc::now().to_rfc3339());
            let _ = self.persist_locked(&guard);
        }
    }

    /// Sliding 60-second window per-(slug, client_key) rate limit check.
    /// Returns `Ok(())` if allowed, or `Err(retry_after_secs)` if exceeded.
    pub fn check_rate_limit(&self, slug: &str, client_key: &str, limit: Option<u32>) -> Result<(), u64> {
        let Some(max_hits) = limit.filter(|&n| n > 0) else {
            return Ok(());
        };
        let now = Utc::now().timestamp();
        let cutoff = now - 60;
        let key = (slug.to_lowercase(), client_key.to_string());
        let mut windows = self.rate_windows.write().unwrap();
        let hits = windows.entry(key).or_default();
        hits.retain(|&ts| ts > cutoff);
        if hits.len() >= max_hits as usize {
            let oldest = hits.first().copied().unwrap_or(now);
            let retry_after = (oldest + 60 - now).max(1) as u64;
            return Err(retry_after);
        }
        hits.push(now);
        Ok(())
    }

    // --- API Keys CRUD ---

    pub fn list_keys(&self) -> Vec<ApiKeyMeta> {
        let now = Utc::now();
        let guard = self.state.read().unwrap();
        guard.api_keys.iter().map(|k| key_to_meta(k, now)).collect()
    }

    pub fn create_key(&self, req: CreateApiKeyRequest) -> Result<CreatedApiKey, String> {
        let name = req.name.trim().to_string();
        if name.is_empty() || name.len() > 100 {
            return Err("API key name must be 1–100 characters".to_string());
        }
        let scopes = normalize_scopes(req.scopes)?;
        let raw_bytes = random_bytes::<32>()?;
        let plaintext = format!("{}{}", API_KEY_PREFIX, b64url_encode(&raw_bytes));
        let key_hash = hex_encode(&sha256(plaintext.as_bytes()));
        let key_prefix = format!("{}…", &plaintext[..plaintext.len().min(12)]);
        let now = Utc::now();
        let expires_at = req
            .expires_in_days
            .filter(|&d| d > 0)
            .map(|d| (now + Duration::days(d.min(3650) as i64)).to_rfc3339());

        let record = ApiKeyRecord {
            id: uuid::Uuid::new_v4().to_string(),
            name,
            key_prefix,
            key_hash,
            scopes,
            enabled: true,
            expires_at,
            created_at: now.to_rfc3339(),
            last_used_at: None,
            use_count: 0,
        };
        let meta = key_to_meta(&record, now);

        let mut guard = self.state.write().unwrap();
        guard.api_keys.push(record);
        self.persist_locked(&guard)?;
        Ok(CreatedApiKey {
            key: plaintext,
            meta,
        })
    }

    pub fn toggle_key(&self, id: &str) -> Result<ApiKeyMeta, String> {
        let now = Utc::now();
        let mut guard = self.state.write().unwrap();
        let idx = guard
            .api_keys
            .iter()
            .position(|k| k.id == id)
            .ok_or_else(|| format!("API key '{}' not found", id))?;
        guard.api_keys[idx].enabled = !guard.api_keys[idx].enabled;
        let meta = key_to_meta(&guard.api_keys[idx], now);
        self.persist_locked(&guard)?;
        Ok(meta)
    }

    pub fn delete_key(&self, id: &str) -> Result<bool, String> {
        let mut guard = self.state.write().unwrap();
        let before = guard.api_keys.len();
        guard.api_keys.retain(|k| k.id != id);
        let removed = guard.api_keys.len() < before;
        if removed {
            self.persist_locked(&guard)?;
        }
        Ok(removed)
    }

    pub fn verify_api_key(&self, raw_key: &str) -> Result<AuthenticatedApiKey, ApiKeyVerifyError> {
        let trimmed = raw_key.trim();
        if !trimmed.starts_with(API_KEY_PREFIX) || trimmed.len() < 16 {
            return Err(ApiKeyVerifyError::Invalid);
        }
        let digest = hex_encode(&sha256(trimmed.as_bytes()));
        let now = Utc::now();

        let mut guard = self.state.write().unwrap();
        let found = guard
            .api_keys
            .iter_mut()
            .find(|k| constant_time_eq_str(&k.key_hash, &digest));
        let Some(rec) = found else {
            return Err(ApiKeyVerifyError::Invalid);
        };
        if !rec.enabled {
            return Err(ApiKeyVerifyError::Revoked);
        }
        if is_expired(rec.expires_at.as_deref(), now) {
            return Err(ApiKeyVerifyError::Expired);
        }
        rec.use_count = rec.use_count.saturating_add(1);
        rec.last_used_at = Some(now.to_rfc3339());
        let auth_key = AuthenticatedApiKey {
            id: rec.id.clone(),
            name: rec.name.clone(),
            key_prefix: rec.key_prefix.clone(),
            scopes: rec.scopes.clone(),
        };
        let _ = self.persist_locked(&guard);
        Ok(auth_key)
    }

    // --- Access Policy Evaluation ---

    pub fn is_action_public(&self, action: &AccessAction) -> bool {
        let guard = self.state.read().unwrap();
        match action {
            AccessAction::PublicCatalog => true,
            AccessAction::AppRoute { slug } => {
                let clean = slug.trim().to_lowercase();
                guard
                    .apps
                    .iter()
                    .any(|a| a.slug == clean && a.enabled && a.visibility == AppVisibility::Public)
            }
            AccessAction::UiFile { rel_path } => {
                let norm = clean_rel(rel_path);
                guard.apps.iter().any(|a| {
                    a.enabled
                        && a.visibility == AppVisibility::Public
                        && a.kind == AppKind::Ui
                        && clean_rel(&a.target) == norm
                })
            }
            AccessAction::InvokeScript { rel_path } => {
                let norm = clean_rel(rel_path);
                guard.apps.iter().any(|a| {
                    if !a.enabled || a.visibility != AppVisibility::Public {
                        return false;
                    }
                    if a.kind == AppKind::Api && clean_rel(&a.target) == norm {
                        return true;
                    }
                    if a.kind == AppKind::Ui
                        && a.allowed_scripts.iter().any(|s| path_matches_rule(s, &norm))
                    {
                        return true;
                    }
                    false
                })
            }
            AccessAction::ServiceClient { service_name } => {
                let svc = service_name.trim();
                guard.apps.iter().any(|a| {
                    a.enabled
                        && a.visibility == AppVisibility::Public
                        && a.allowed_services.iter().any(|s| s == "*" || s == svc)
                })
            }
            AccessAction::InvokeRoot | AccessAction::FilesRead | AccessAction::WorkbenchAdmin => {
                false
            }
        }
    }

    pub fn api_key_allows(&self, key: &AuthenticatedApiKey, action: &AccessAction) -> bool {
        if key.scopes.iter().any(|s| s == "admin") {
            return true;
        }
        let guard = self.state.read().unwrap();
        match action {
            AccessAction::PublicCatalog => true,
            AccessAction::AppRoute { slug } => {
                let clean = slug.trim().to_lowercase();
                let Some(app) = guard.apps.iter().find(|a| a.slug == clean && a.enabled) else {
                    // Let handler return 404 for unknown slug if key has app:* or app:<slug>
                    return key.scopes.iter().any(|s| s == "app:*" || s == &format!("app:{}", clean));
                };
                if app.visibility == AppVisibility::Private {
                    return false;
                }
                if app.visibility == AppVisibility::Public {
                    return true;
                }
                let app_target = clean_rel(&app.target);
                key.scopes.iter().any(|s| {
                    s == "app:*"
                        || s == &format!("app:{}", clean)
                        || (app.kind == AppKind::Ui && scope_matches_path(s, "ui:", &app_target))
                        || (app.kind == AppKind::Api && scope_matches_path(s, "invoke:", &app_target))
                })
            }
            AccessAction::UiFile { rel_path } => {
                let norm = clean_rel(rel_path);
                if key.scopes.iter().any(|s| scope_matches_path(s, "ui:", &norm)) {
                    return true;
                }
                // Also allow if key has app:<slug> or app:* for an enabled non-private UI app targeting this file
                guard.apps.iter().any(|a| {
                    a.enabled
                        && a.visibility != AppVisibility::Private
                        && a.kind == AppKind::Ui
                        && clean_rel(&a.target) == norm
                        && (a.visibility == AppVisibility::Public
                            || key
                                .scopes
                                .iter()
                                .any(|s| s == "app:*" || s == &format!("app:{}", a.slug)))
                })
            }
            AccessAction::InvokeScript { rel_path } => {
                let norm = clean_rel(rel_path);
                if key.scopes.iter().any(|s| scope_matches_path(s, "invoke:", &norm)) {
                    return true;
                }
                // Also allow if key grants access to a non-private app that targets or allowlists this script
                guard.apps.iter().any(|a| {
                    if !a.enabled || a.visibility == AppVisibility::Private {
                        return false;
                    }
                    let matches_script = (a.kind == AppKind::Api && clean_rel(&a.target) == norm)
                        || a.allowed_scripts.iter().any(|p| path_matches_rule(p, &norm));
                    if !matches_script {
                        return false;
                    }
                    a.visibility == AppVisibility::Public
                        || key
                            .scopes
                            .iter()
                            .any(|s| s == "app:*" || s == &format!("app:{}", a.slug))
                })
            }
            AccessAction::InvokeRoot => key.scopes.iter().any(|s| s == "invoke:*"),
            AccessAction::ServiceClient { service_name } => {
                let svc = service_name.trim();
                if key
                    .scopes
                    .iter()
                    .any(|s| s == "service:*" || s == &format!("service:{}", svc))
                {
                    return true;
                }
                guard.apps.iter().any(|a| {
                    a.enabled
                        && a.visibility != AppVisibility::Private
                        && a.allowed_services.iter().any(|s| s == "*" || s == svc)
                        && (a.visibility == AppVisibility::Public
                            || key
                                .scopes
                                .iter()
                                .any(|s| s == "app:*" || s == &format!("app:{}", a.slug)))
                })
            }
            AccessAction::FilesRead => key.scopes.iter().any(|s| s == "files:read"),
            AccessAction::WorkbenchAdmin => false,
        }
    }

    /// Resolve matching `Access-Control-Allow-Origin` value for an app slug (if configured).
    pub fn cors_origin_for_app(&self, slug: &str, req_origin: Option<&str>) -> Option<String> {
        let app = self.get_app(slug)?;
        if !app.enabled || app.cors_origins.is_empty() {
            return None;
        }
        match_cors_origin(&app.cors_origins, req_origin)
    }

    /// Resolve matching `Access-Control-Allow-Origin` for a direct `/invoke/<rel_path>` call.
    pub fn cors_origin_for_script(&self, rel_path: &str, req_origin: Option<&str>) -> Option<String> {
        let norm = clean_rel(rel_path);
        let guard = self.state.read().unwrap();
        for app in &guard.apps {
            if !app.enabled || app.cors_origins.is_empty() {
                continue;
            }
            let matches = (app.kind == AppKind::Api && clean_rel(&app.target) == norm)
                || app.allowed_scripts.iter().any(|s| path_matches_rule(s, &norm));
            if matches {
                if let Some(allowed) = match_cors_origin(&app.cors_origins, req_origin) {
                    return Some(allowed);
                }
            }
        }
        None
    }
}

// --- Helpers ---

fn match_cors_origin(allowed: &[String], req_origin: Option<&str>) -> Option<String> {
    if allowed.iter().any(|o| o == "*") {
        return Some("*".to_string());
    }
    let origin = req_origin?.trim();
    if origin.is_empty() {
        return None;
    }
    allowed
        .iter()
        .find(|o| o.eq_ignore_ascii_case(origin))
        .cloned()
}

pub fn apply_cors_headers(headers: &mut HeaderMap, allow_origin: &str) {
    if let Ok(v) = HeaderValue::from_str(allow_origin) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization, X-API-Key"),
    );
    headers.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("86400"),
    );
    if allow_origin != "*" {
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    }
}

/// Extract an API key (`mlk_...`) from `X-API-Key`, `Authorization: Bearer mlk_...`, or `?api_key=...`.
pub fn extract_api_key(headers: &HeaderMap, query: Option<&str>) -> Option<String> {
    if let Some(val) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        let t = val.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(raw) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let trimmed = raw.trim();
        if let Some((scheme, tok)) = trimmed.split_once(' ') {
            let t = tok.trim();
            if scheme.eq_ignore_ascii_case("bearer") && t.starts_with(API_KEY_PREFIX) {
                return Some(t.to_string());
            }
        }
    }
    if let Some(q) = query {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "api_key" && !v.is_empty() {
                    return Some(percent_decode_simple(v));
                }
            }
        }
    }
    None
}

pub fn extract_client_ip(headers: &HeaderMap) -> String {
    if let Some(xff) = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
    {
        if let Some(first) = xff.split(',').next().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            return first.to_string();
        }
    }
    if let Some(xri) = headers.get("x-real-ip").and_then(|v| v.to_str().ok()) {
        let t = xri.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    "local".to_string()
}

fn percent_decode_simple(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn key_to_meta(rec: &ApiKeyRecord, now: DateTime<Utc>) -> ApiKeyMeta {
    ApiKeyMeta {
        id: rec.id.clone(),
        name: rec.name.clone(),
        key_prefix: rec.key_prefix.clone(),
        scopes: rec.scopes.clone(),
        enabled: rec.enabled,
        expired: is_expired(rec.expires_at.as_deref(), now),
        expires_at: rec.expires_at.clone(),
        created_at: rec.created_at.clone(),
        last_used_at: rec.last_used_at.clone(),
        use_count: rec.use_count,
    }
}

fn is_expired(expires_at: Option<&str>, now: DateTime<Utc>) -> bool {
    let Some(raw) = expires_at else {
        return false;
    };
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&Utc) <= now)
        .unwrap_or(false)
}

fn clean_rel(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

fn path_matches_rule(rule: &str, rel_path: &str) -> bool {
    let r = clean_rel(rule);
    if r == "*" {
        return true;
    }
    if let Some(prefix) = r.strip_suffix('*') {
        return rel_path.starts_with(prefix);
    }
    if r.ends_with('/') {
        return rel_path.starts_with(&r);
    }
    rel_path == r
}

fn scope_matches_path(scope: &str, prefix: &str, rel_path: &str) -> bool {
    let Some(pattern) = scope.strip_prefix(prefix) else {
        return false;
    };
    path_matches_rule(pattern, rel_path)
}

pub fn validate_slug(raw: &str) -> Result<String, String> {
    let slug = raw.trim().to_lowercase();
    if slug.is_empty() || slug.len() > 64 {
        return Err("Slug must be 1–64 characters".to_string());
    }
    let first = slug.as_bytes()[0];
    if !first.is_ascii_alphanumeric() {
        return Err("Slug must start with a letter or digit".to_string());
    }
    if !slug
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err("Slug may only contain lowercase letters, digits, '-' and '_'".to_string());
    }
    if matches!(
        slug.as_str(),
        "api" | "ui" | "apps" | "invoke" | "workbench" | "style.css" | "app.js"
    ) {
        return Err(format!("Slug '{}' is reserved", slug));
    }
    Ok(slug)
}

fn normalize_rel_path(raw: &str) -> Result<String, String> {
    let clean = clean_rel(raw);
    if clean.is_empty() {
        return Err("Target file path cannot be empty".to_string());
    }
    if clean.split('/').any(|seg| seg == "..") {
        return Err("Target path cannot contain '..'".to_string());
    }
    Ok(clean)
}

fn normalize_path_list(items: Vec<String>) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "*" {
            if !out.iter().any(|x| x == "*") {
                out.push("*".to_string());
            }
            continue;
        }
        let norm = normalize_rel_path(trimmed)?;
        if !out.contains(&norm) {
            out.push(norm);
        }
    }
    Ok(out)
}

fn normalize_name_list(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        let t = item.trim().to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    out
}

fn normalize_origin_list(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        let t = item.trim().trim_end_matches('/').to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    out
}

fn normalize_scopes(items: Vec<String>) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for raw in items {
        let s = raw.trim().to_string();
        if s.is_empty() {
            continue;
        }
        let valid = s == "admin"
            || s == "files:read"
            || s.starts_with("invoke:")
            || s.starts_with("ui:")
            || s.starts_with("app:")
            || s.starts_with("service:");
        if !valid {
            return Err(format!(
                "Invalid scope '{}'. Use admin, files:read, invoke:<path|*>, ui:<path|*>, app:<slug|*>, or service:<name|*>",
                s
            ));
        }
        if let Some((_, rest)) = s.split_once(':') {
            if rest.trim().is_empty() || rest.contains("..") {
                return Err(format!("Invalid scope target in '{}'", s));
            }
        }
        if !out.contains(&s) {
            out.push(s);
        }
    }
    if out.is_empty() {
        return Err("At least one scope is required".to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_slug_validation_and_scope_matching() {
        assert_eq!(validate_slug("My-App_1").unwrap(), "my-app_1");
        assert!(validate_slug("").is_err());
        assert!(validate_slug("-bad").is_err());
        assert!(validate_slug("api").is_err());
        assert!(validate_slug("a/b").is_err());

        assert!(scope_matches_path("invoke:*", "invoke:", "scripts/greet.mini"));
        assert!(scope_matches_path(
            "invoke:scripts/*",
            "invoke:",
            "scripts/greet.mini"
        ));
        assert!(scope_matches_path(
            "invoke:scripts/greet.mini",
            "invoke:",
            "scripts/greet.mini"
        ));
        assert!(!scope_matches_path(
            "invoke:scripts/other.mini",
            "invoke:",
            "scripts/greet.mini"
        ));
    }

    #[test]
    fn test_deploy_manager_persistence_keys_and_rate_limit() {
        let dir = std::env::temp_dir().join(format!("pscram-deploy-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let mgr = DeployManager::open(&dir);
        let app = mgr
            .create_app(CreateAppRequest {
                slug: "greeter".to_string(),
                name: Some("Public Greeter".to_string()),
                description: Some("Demo".to_string()),
                kind: AppKind::Ui,
                target: "uis/greeter.ui".to_string(),
                visibility: AppVisibility::Public,
                enabled: true,
                hide_workbench_chrome: true,
                allowed_scripts: vec!["scripts/greet.mini".to_string()],
                allowed_services: vec!["taskboard".to_string()],
                allow_get_invoke: false,
                cors_origins: vec!["https://johnwesthoff.com".to_string()],
                function: None,
                rate_limit_per_min: Some(2),
            })
            .unwrap();
        assert_eq!(app.slug, "greeter");
        assert!(mgr.is_action_public(&AccessAction::AppRoute {
            slug: "greeter".to_string()
        }));
        assert!(mgr.is_action_public(&AccessAction::UiFile {
            rel_path: "uis/greeter.ui".to_string()
        }));
        assert!(mgr.is_action_public(&AccessAction::InvokeScript {
            rel_path: "scripts/greet.mini".to_string()
        }));
        assert!(!mgr.is_action_public(&AccessAction::InvokeScript {
            rel_path: "scripts/secret_admin.mini".to_string()
        }));
        assert!(mgr.is_action_public(&AccessAction::ServiceClient {
            service_name: "taskboard".to_string()
        }));

        // Rate limit
        assert!(mgr.check_rate_limit("greeter", "1.2.3.4", Some(2)).is_ok());
        assert!(mgr.check_rate_limit("greeter", "1.2.3.4", Some(2)).is_ok());
        assert!(mgr.check_rate_limit("greeter", "1.2.3.4", Some(2)).is_err());

        // Scoped API keys
        let created = mgr
            .create_key(CreateApiKeyRequest {
                name: "CI Key".to_string(),
                scopes: vec!["invoke:scripts/greet.mini".to_string()],
                expires_in_days: Some(30),
            })
            .unwrap();
        assert!(created.key.starts_with("mlk_"));

        // Reopen from disk to verify persistence & hash-only storage
        let raw_file = fs::read_to_string(dir.join(DEPLOY_CONFIG_FILE)).unwrap();
        assert!(!raw_file.contains(&created.key));

        let mgr2 = DeployManager::open(&dir);
        let authed = mgr2.verify_api_key(&created.key).unwrap();
        assert!(mgr2.api_key_allows(
            &authed,
            &AccessAction::InvokeScript {
                rel_path: "scripts/greet.mini".to_string()
            }
        ));
        assert!(!mgr2.api_key_allows(&authed, &AccessAction::WorkbenchAdmin));

        let _ = fs::remove_dir_all(&dir);
    }
}
