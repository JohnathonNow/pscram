//! Phase 1 Capability-Based RBAC & Resource-Scoped Permissions Engine.
//!
//! Maps authenticated local Unix users, Unix groups, and default fallback roles
//! to fine-grained capabilities (`files:read`, `files:write`, `kernel:exec`,
//! `sql:read`, `sql:write`, `ui:view`, `invoke:call`, `services:use`,
//! `services:manage`, `jobs:manage`, `schedules:manage`, `secrets:read`,
//! `secrets:write`, `ai:use`, `admin:policy`) plus glob-based path/service
//! allow and deny rules.

use crate::auth::AuthenticatedUser;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// Fine-grained workbench capabilities.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum Cap {
    #[serde(rename = "files:read")]
    FilesRead,
    #[serde(rename = "files:write")]
    FilesWrite,
    #[serde(rename = "files:delete")]
    FilesDelete,
    #[serde(rename = "ui:view")]
    UiView,
    #[serde(rename = "invoke:call")]
    InvokeCall,
    #[serde(rename = "sql:read")]
    SqlRead,
    #[serde(rename = "sql:write")]
    SqlWrite,
    #[serde(rename = "kernel:exec")]
    KernelExec,
    #[serde(rename = "jobs:manage")]
    JobsManage,
    #[serde(rename = "services:use")]
    ServicesUse,
    #[serde(rename = "services:manage")]
    ServicesManage,
    #[serde(rename = "schedules:manage")]
    SchedulesManage,
    #[serde(rename = "secrets:read")]
    SecretsRead,
    #[serde(rename = "secrets:write")]
    SecretsWrite,
    #[serde(rename = "ai:use")]
    AiUse,
    #[serde(rename = "admin:policy")]
    AdminPolicy,
}

impl Cap {
    pub const ALL: &'static [Cap] = &[
        Cap::FilesRead,
        Cap::FilesWrite,
        Cap::FilesDelete,
        Cap::UiView,
        Cap::InvokeCall,
        Cap::SqlRead,
        Cap::SqlWrite,
        Cap::KernelExec,
        Cap::JobsManage,
        Cap::ServicesUse,
        Cap::ServicesManage,
        Cap::SchedulesManage,
        Cap::SecretsRead,
        Cap::SecretsWrite,
        Cap::AiUse,
        Cap::AdminPolicy,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Cap::FilesRead => "files:read",
            Cap::FilesWrite => "files:write",
            Cap::FilesDelete => "files:delete",
            Cap::UiView => "ui:view",
            Cap::InvokeCall => "invoke:call",
            Cap::SqlRead => "sql:read",
            Cap::SqlWrite => "sql:write",
            Cap::KernelExec => "kernel:exec",
            Cap::JobsManage => "jobs:manage",
            Cap::ServicesUse => "services:use",
            Cap::ServicesManage => "services:manage",
            Cap::SchedulesManage => "schedules:manage",
            Cap::SecretsRead => "secrets:read",
            Cap::SecretsWrite => "secrets:write",
            Cap::AiUse => "ai:use",
            Cap::AdminPolicy => "admin:policy",
        }
    }

    pub fn parse(s: &str) -> Option<Cap> {
        match s.trim() {
            "files:read" => Some(Cap::FilesRead),
            "files:write" => Some(Cap::FilesWrite),
            "files:delete" => Some(Cap::FilesDelete),
            "ui:view" => Some(Cap::UiView),
            "invoke:call" => Some(Cap::InvokeCall),
            "sql:read" => Some(Cap::SqlRead),
            "sql:write" => Some(Cap::SqlWrite),
            "kernel:exec" => Some(Cap::KernelExec),
            "jobs:manage" => Some(Cap::JobsManage),
            "services:use" => Some(Cap::ServicesUse),
            "services:manage" => Some(Cap::ServicesManage),
            "schedules:manage" => Some(Cap::SchedulesManage),
            "secrets:read" => Some(Cap::SecretsRead),
            "secrets:write" => Some(Cap::SecretsWrite),
            "ai:use" => Some(Cap::AiUse),
            "admin:policy" => Some(Cap::AdminPolicy),
            _ => None,
        }
    }
}

/// Resolved request caller identity attached by `auth_middleware`.
#[derive(Debug, Clone)]
pub enum Principal {
    /// Internal loopback request authenticated via `X-Internal-Token`.
    Internal,
    /// Authenticated user (PAM + JWT).
    User(AuthenticatedUser),
    /// Unauthenticated local caller (only possible when `--require-login` is off).
    Anonymous,
}

impl Principal {
    pub fn username(&self) -> &str {
        match self {
            Principal::Internal => "__internal__",
            Principal::User(u) => &u.username,
            Principal::Anonymous => "anonymous",
        }
    }

    pub fn groups(&self) -> &[String] {
        match self {
            Principal::User(u) => &u.groups,
            _ => &[],
        }
    }
}

/// Path / service scoped allow rule.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PathRule {
    /// `"*"`, `"user:<name>"`, `"group:<grp>"`, or `"role:<role>"`.
    pub principal: String,
    /// Capabilities granted by this rule (or `["*"]`).
    #[serde(default)]
    pub allow: Vec<String>,
    /// Optional workspace path globs (e.g. `"notebooks/analytics/**"`, `"data/*.sqlite"`).
    #[serde(default)]
    pub paths: Vec<String>,
    /// Optional service name globs (e.g. `"sales_*"`, `"taskboard"`).
    #[serde(default)]
    pub services: Vec<String>,
}

/// Explicit deny rule (always takes precedence over role & allow rules).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DenyRule {
    /// `"*"`, `"user:<name>"`, `"group:<grp>"`, or `"role:<role>"`.
    pub principal: String,
    /// Optional capability list to deny; empty means deny ALL capabilities on matching target.
    #[serde(default)]
    pub caps: Vec<String>,
    /// Optional workspace path globs to deny.
    #[serde(default)]
    pub paths: Vec<String>,
    /// Optional service name globs to deny.
    #[serde(default)]
    pub services: Vec<String>,
    /// Optional role exempt from this deny rule (e.g. `"admin"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unless_role: Option<String>,
}

/// Declarative permissions policy (loaded from JSON file or defaults).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionsPolicy {
    /// Fallback role when a user matches no `user_roles` or `group_roles` entry.
    #[serde(default = "default_admin_role")]
    pub default_role: String,
    /// Optional custom role definitions (`role_name -> [cap_strings | "*"]`).
    #[serde(default)]
    pub roles: BTreeMap<String, Vec<String>>,
    /// Map Unix group name -> role name.
    #[serde(default)]
    pub group_roles: BTreeMap<String, String>,
    /// Map Unix username -> role name.
    #[serde(default)]
    pub user_roles: BTreeMap<String, String>,
    /// Resource-scoped allow rules.
    #[serde(default)]
    pub path_rules: Vec<PathRule>,
    /// Explicit deny rules (always override allow).
    #[serde(default)]
    pub deny: Vec<DenyRule>,
}

fn default_admin_role() -> String {
    "admin".to_string()
}

impl Default for PermissionsPolicy {
    fn default() -> Self {
        Self {
            default_role: "admin".to_string(),
            roles: BTreeMap::new(),
            group_roles: BTreeMap::new(),
            user_roles: BTreeMap::new(),
            path_rules: Vec::new(),
            deny: Vec::new(),
        }
    }
}

/// Built-in preset roles and their capability sets.
pub fn builtin_role_caps(role: &str) -> Option<Vec<Cap>> {
    match role.trim().to_ascii_lowercase().as_str() {
        "viewer" => Some(vec![Cap::FilesRead, Cap::SqlRead, Cap::UiView]),
        "app_user" => Some(vec![Cap::UiView, Cap::InvokeCall, Cap::ServicesUse]),
        "analyst" => Some(vec![
            Cap::FilesRead,
            Cap::FilesWrite,
            Cap::SqlRead,
            Cap::UiView,
            Cap::InvokeCall,
            Cap::KernelExec,
            Cap::JobsManage,
            Cap::ServicesUse,
            Cap::AiUse,
        ]),
        "developer" => Some(vec![
            Cap::FilesRead,
            Cap::FilesWrite,
            Cap::FilesDelete,
            Cap::SqlRead,
            Cap::SqlWrite,
            Cap::UiView,
            Cap::InvokeCall,
            Cap::KernelExec,
            Cap::JobsManage,
            Cap::ServicesUse,
            Cap::ServicesManage,
            Cap::SchedulesManage,
            Cap::SecretsRead,
            Cap::AiUse,
        ]),
        "admin" => Some(Cap::ALL.to_vec()),
        _ => None,
    }
}

pub fn builtin_roles_summary() -> BTreeMap<String, Vec<&'static str>> {
    let mut map = BTreeMap::new();
    for role in ["viewer", "app_user", "analyst", "developer", "admin"] {
        if let Some(caps) = builtin_role_caps(role) {
            map.insert(role.to_string(), caps.into_iter().map(Cap::as_str).collect());
        }
    }
    map
}

#[derive(Debug, Clone, Serialize)]
pub struct ResolvedIdentity {
    pub username: String,
    pub groups: Vec<String>,
    pub role: String,
    pub roles: Vec<String>,
    pub capabilities: Vec<String>,
    pub enforced: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PolicyCheckDecision {
    pub allowed: bool,
    pub role: String,
    pub roles: Vec<String>,
    pub reason: String,
}

/// Sensitive internal files that only `admin:policy` principals may access via file APIs.
const PROTECTED_INTERNAL_FILES: &[&str] = &[
    ".minilang-secrets.enc",
    ".minilang-secrets.key",
    ".mlnb-permissions.json",
];

fn normalize_rel_path(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

fn is_protected_internal_path(path: &str) -> bool {
    let norm = normalize_rel_path(path);
    let fname = norm.rsplit('/').next().unwrap_or(&norm);
    PROTECTED_INTERNAL_FILES.contains(&norm.as_str())
        || PROTECTED_INTERNAL_FILES.contains(&fname)
}

/// Pure-Rust glob matcher supporting `*` (single segment), `**` (cross-segment), and `?`.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    let pat = normalize_rel_path(pattern);
    let txt = normalize_rel_path(text);
    if pat == "*" || pat == "**" {
        return true;
    }
    let p_chars: Vec<char> = pat.chars().collect();
    let t_chars: Vec<char> = txt.chars().collect();
    glob_match_rec(&p_chars, &t_chars, 0, 0)
}

fn glob_match_rec(p: &[char], t: &[char], mut pi: usize, mut ti: usize) -> bool {
    while pi < p.len() {
        if p[pi] == '*' {
            // Check for `**` (matches across `/`)
            if pi + 1 < p.len() && p[pi + 1] == '*' {
                while pi + 1 < p.len() && p[pi + 1] == '*' {
                    pi += 1;
                }
                // Optional trailing `/` after `**` allows matching zero directories too
                let skip_slash = pi + 1 < p.len() && p[pi + 1] == '/';
                let next_pi = if skip_slash { pi + 2 } else { pi + 1 };
                if next_pi == p.len() {
                    return true;
                }
                for k in ti..=t.len() {
                    if !skip_slash || k == ti || (k > 0 && t[k - 1] == '/') {
                        if glob_match_rec(p, t, next_pi, k) {
                            return true;
                        }
                    }
                }
                return false;
            } else {
                // Single `*`: matches any chars except `/`
                let next_pi = pi + 1;
                for k in ti..=t.len() {
                    if k > ti && t[k - 1] == '/' {
                        break;
                    }
                    if glob_match_rec(p, t, next_pi, k) {
                        return true;
                    }
                }
                return false;
            }
        } else if p[pi] == '?' {
            if ti >= t.len() || t[ti] == '/' {
                return false;
            }
            pi += 1;
            ti += 1;
        } else {
            if ti >= t.len() || p[pi] != t[ti] {
                return false;
            }
            pi += 1;
            ti += 1;
        }
    }
    ti == t.len()
}

fn principal_matches(spec: &str, username: &str, groups: &[String], roles: &BTreeSet<String>) -> bool {
    let s = spec.trim();
    if s == "*" {
        return true;
    }
    if let Some(u) = s.strip_prefix("user:") {
        return u.trim() == username;
    }
    if let Some(g) = s.strip_prefix("group:") {
        let g = g.trim();
        return groups.iter().any(|ug| ug == g);
    }
    if let Some(r) = s.strip_prefix("role:") {
        let r = r.trim();
        return roles.contains(r);
    }
    // Bare name matches username
    s == username
}

fn cap_list_contains(list: &[String], cap: Cap) -> bool {
    let target = cap.as_str();
    list.iter().any(|item| {
        let s = item.trim();
        s == "*" || s == target
    })
}

fn expand_role_caps(policy: &PermissionsPolicy, role: &str, out: &mut BTreeSet<Cap>) {
    if let Some(custom) = policy.roles.get(role) {
        for item in custom {
            let s = item.trim();
            if s == "*" {
                for &c in Cap::ALL {
                    out.insert(c);
                }
            } else if let Some(c) = Cap::parse(s) {
                out.insert(c);
            }
        }
        return;
    }
    if let Some(caps) = builtin_role_caps(role) {
        for c in caps {
            out.insert(c);
        }
    }
}

fn pick_primary_role(roles: &BTreeSet<String>, fallback: &str) -> String {
    for ranked in ["admin", "developer", "analyst", "app_user", "viewer"] {
        if roles.contains(ranked) {
            return ranked.to_string();
        }
    }
    roles
        .iter()
        .next()
        .cloned()
        .unwrap_or_else(|| fallback.to_string())
}

pub struct PermissionEngine {
    policy_path: PathBuf,
    enforced: bool,
    policy: RwLock<PermissionsPolicy>,
}

impl PermissionEngine {
    /// Load policy from explicit `--permissions-file`, or `<workspace>/.mlnb-permissions.json`
    /// if present, or build a default policy with optional `--default-role`.
    pub fn open(
        workspace_root: &Path,
        explicit_file: Option<PathBuf>,
        default_role_override: Option<String>,
        auth_enabled: bool,
    ) -> Result<Self, String> {
        let default_path = workspace_root.join(".mlnb-permissions.json");
        let (policy_path, has_explicit_file) = match explicit_file {
            Some(p) => (p, true),
            None => (default_path, false),
        };

        let mut loaded_from_disk = false;
        let mut policy = if policy_path.is_file() {
            let raw = std::fs::read_to_string(&policy_path)
                .map_err(|e| format!("Failed to read permissions file '{}': {}", policy_path.display(), e))?;
            let parsed: PermissionsPolicy = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid permissions JSON '{}': {}", policy_path.display(), e))?;
            loaded_from_disk = true;
            parsed
        } else if has_explicit_file {
            return Err(format!(
                "Permissions file '{}' does not exist",
                policy_path.display()
            ));
        } else {
            PermissionsPolicy::default()
        };

        let has_role_override = default_role_override.is_some();
        if let Some(role) = default_role_override {
            policy.default_role = role;
        }
        Self::validate_policy(&policy)?;

        // Enforcement is active whenever a policy file exists, a default role override was set,
        // or authentication is enabled.
        let enforced = loaded_from_disk || has_role_override || auth_enabled;

        Ok(Self {
            policy_path,
            enforced,
            policy: RwLock::new(policy),
        })
    }

    pub fn validate_policy(policy: &PermissionsPolicy) -> Result<(), String> {
        let valid_role = |name: &str| {
            builtin_role_caps(name).is_some() || policy.roles.contains_key(name)
        };
        if !valid_role(&policy.default_role) {
            return Err(format!(
                "Unknown default_role '{}' (built-in roles: viewer, app_user, analyst, developer, admin)",
                policy.default_role
            ));
        }
        for (rname, caps) in &policy.roles {
            if rname.trim().is_empty() {
                return Err("Custom role name cannot be empty".to_string());
            }
            for c in caps {
                if c.trim() != "*" && Cap::parse(c).is_none() {
                    return Err(format!("Unknown capability '{}' in custom role '{}'", c, rname));
                }
            }
        }
        for (g, r) in &policy.group_roles {
            if !valid_role(r) {
                return Err(format!("Unknown role '{}' mapped for group '{}'", r, g));
            }
        }
        for (u, r) in &policy.user_roles {
            if !valid_role(r) {
                return Err(format!("Unknown role '{}' mapped for user '{}'", r, u));
            }
        }
        for rule in &policy.path_rules {
            for c in &rule.allow {
                if c.trim() != "*" && Cap::parse(c).is_none() {
                    return Err(format!("Unknown capability '{}' in path_rules", c));
                }
            }
        }
        for rule in &policy.deny {
            for c in &rule.caps {
                if c.trim() != "*" && Cap::parse(c).is_none() {
                    return Err(format!("Unknown capability '{}' in deny rules", c));
                }
            }
        }
        Ok(())
    }

    pub fn is_enforced(&self) -> bool {
        self.enforced
    }

    pub fn policy_path(&self) -> &Path {
        &self.policy_path
    }

    pub fn get_policy(&self) -> PermissionsPolicy {
        self.policy.read().unwrap().clone()
    }

    pub fn update_policy(&self, next: PermissionsPolicy) -> Result<(), String> {
        Self::validate_policy(&next)?;
        let encoded = serde_json::to_string_pretty(&next)
            .map_err(|e| format!("Failed to serialize policy: {}", e))?;
        if let Some(parent) = self.policy_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create policy directory: {}", e))?;
        }
        let tmp = self.policy_path.with_extension("json.tmp");
        std::fs::write(&tmp, encoded.as_bytes())
            .map_err(|e| format!("Failed to write permissions file: {}", e))?;
        std::fs::rename(&tmp, &self.policy_path)
            .map_err(|e| format!("Failed to save permissions file: {}", e))?;
        *self.policy.write().unwrap() = next;
        Ok(())
    }

    fn resolve_roles_and_caps(
        policy: &PermissionsPolicy,
        username: &str,
        groups: &[String],
    ) -> (BTreeSet<String>, BTreeSet<Cap>) {
        let mut roles = BTreeSet::new();
        if let Some(r) = policy.user_roles.get(username) {
            roles.insert(r.clone());
        }
        for g in groups {
            if let Some(r) = policy.group_roles.get(g) {
                roles.insert(r.clone());
            }
        }
        if roles.is_empty() {
            roles.insert(policy.default_role.clone());
        }

        let mut caps = BTreeSet::new();
        for r in &roles {
            expand_role_caps(policy, r, &mut caps);
        }
        (roles, caps)
    }

    pub fn resolve_identity(&self, principal: &Principal) -> ResolvedIdentity {
        if matches!(principal, Principal::Internal) || !self.enforced {
            return ResolvedIdentity {
                username: principal.username().to_string(),
                groups: principal.groups().to_vec(),
                role: "admin".to_string(),
                roles: vec!["admin".to_string()],
                capabilities: Cap::ALL.iter().map(|c| c.as_str().to_string()).collect(),
                enforced: self.enforced,
            };
        }

        let policy = self.policy.read().unwrap();
        let (roles, mut caps) =
            Self::resolve_roles_and_caps(&policy, principal.username(), principal.groups());
        // Include capabilities granted via path_rules so UI knows the user has scoped access
        for rule in &policy.path_rules {
            if principal_matches(&rule.principal, principal.username(), principal.groups(), &roles) {
                for c in &rule.allow {
                    if c.trim() == "*" {
                        for &all_c in Cap::ALL {
                            caps.insert(all_c);
                        }
                    } else if let Some(parsed) = Cap::parse(c) {
                        caps.insert(parsed);
                    }
                }
            }
        }
        let primary = pick_primary_role(&roles, &policy.default_role);
        ResolvedIdentity {
            username: principal.username().to_string(),
            groups: principal.groups().to_vec(),
            role: primary,
            roles: roles.into_iter().collect(),
            capabilities: caps.into_iter().map(|c| c.as_str().to_string()).collect(),
            enforced: self.enforced,
        }
    }

    pub fn evaluate_for(
        &self,
        username: &str,
        groups: &[String],
        cap: Cap,
        path: Option<&str>,
        service: Option<&str>,
    ) -> PolicyCheckDecision {
        let policy = self.policy.read().unwrap();
        let (roles, role_caps) = Self::resolve_roles_and_caps(&policy, username, groups);
        let primary = pick_primary_role(&roles, &policy.default_role);
        let roles_vec: Vec<String> = roles.iter().cloned().collect();

        // 1. Built-in guard on sensitive internal files unless caller has admin:policy
        if let Some(p) = path {
            if matches!(cap, Cap::FilesRead | Cap::FilesWrite | Cap::FilesDelete)
                && is_protected_internal_path(p)
                && !role_caps.contains(&Cap::AdminPolicy)
            {
                return PolicyCheckDecision {
                    allowed: false,
                    role: primary,
                    roles: roles_vec,
                    reason: format!(
                        "Access to protected internal file '{}' requires 'admin:policy'",
                        normalize_rel_path(p)
                    ),
                };
            }
        }

        // 2. Explicit deny rules always take precedence
        for rule in &policy.deny {
            if !principal_matches(&rule.principal, username, groups, &roles) {
                continue;
            }
            if let Some(ref exempt) = rule.unless_role {
                if roles.contains(exempt.trim()) {
                    continue;
                }
            }
            if !rule.caps.is_empty() && !cap_list_contains(&rule.caps, cap) {
                continue;
            }
            let path_ok = if rule.paths.is_empty() {
                true
            } else {
                path.map(|p| rule.paths.iter().any(|pat| glob_match(pat, p)))
                    .unwrap_or(false)
            };
            let svc_ok = if rule.services.is_empty() {
                true
            } else {
                service
                    .map(|s| rule.services.iter().any(|pat| glob_match(pat, s)))
                    .unwrap_or(false)
            };
            if path_ok && svc_ok {
                return PolicyCheckDecision {
                    allowed: false,
                    role: primary,
                    roles: roles_vec,
                    reason: format!(
                        "Denied '{}' by policy rule for '{}'",
                        cap.as_str(),
                        rule.principal
                    ),
                };
            }
        }

        // 3. Global role capabilities
        if role_caps.contains(&cap) {
            return PolicyCheckDecision {
                allowed: true,
                role: primary.clone(),
                roles: roles_vec,
                reason: format!("Allowed '{}' via role '{}'", cap.as_str(), primary),
            };
        }

        // 4. Resource-scoped allow rules (`path_rules`)
        for rule in &policy.path_rules {
            if !principal_matches(&rule.principal, username, groups, &roles) {
                continue;
            }
            if !cap_list_contains(&rule.allow, cap) {
                continue;
            }
            let path_ok = if rule.paths.is_empty() {
                true
            } else {
                path.map(|p| rule.paths.iter().any(|pat| glob_match(pat, p)))
                    .unwrap_or(false)
            };
            let svc_ok = if rule.services.is_empty() {
                true
            } else {
                service
                    .map(|s| rule.services.iter().any(|pat| glob_match(pat, s)))
                    .unwrap_or(false)
            };
            if path_ok && svc_ok {
                return PolicyCheckDecision {
                    allowed: true,
                    role: primary,
                    roles: roles_vec,
                    reason: format!(
                        "Allowed '{}' via scoped rule for '{}'",
                        cap.as_str(),
                        rule.principal
                    ),
                };
            }
        }

        PolicyCheckDecision {
            allowed: false,
            role: primary.clone(),
            roles: roles_vec,
            reason: format!(
                "Permission denied: role '{}' lacks capability '{}'",
                primary,
                cap.as_str()
            ),
        }
    }

    pub fn authorize(
        &self,
        principal: &Principal,
        cap: Cap,
        path: Option<&str>,
        service: Option<&str>,
    ) -> Result<(), String> {
        if matches!(principal, Principal::Internal) || !self.enforced {
            return Ok(());
        }
        let decision = self.evaluate_for(
            principal.username(),
            principal.groups(),
            cap,
            path,
            service,
        );
        if decision.allowed {
            Ok(())
        } else {
            Err(decision.reason)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_glob_matching() {
        assert!(glob_match("notebooks/**", "notebooks/a.mnb"));
        assert!(glob_match("notebooks/**", "notebooks/sub/deep/b.mnb"));
        assert!(!glob_match("notebooks/**", "scripts/a.mini"));
        assert!(glob_match("data/*.sqlite", "data/sales.sqlite"));
        assert!(!glob_match("data/*.sqlite", "data/sub/sales.sqlite"));
        assert!(glob_match("uis/sales_*.ui", "uis/sales_q4.ui"));
        assert!(glob_match("a/?/c", "a/b/c"));
        assert!(!glob_match("a/?/c", "a/bb/c"));
    }

    #[test]
    fn test_rbac_path_rules_and_explicit_deny() {
        let mut policy = PermissionsPolicy {
            default_role: "viewer".to_string(),
            ..Default::default()
        };
        policy.group_roles.insert("wheel".into(), "admin".into());
        policy.group_roles.insert("analysts".into(), "analyst".into());
        policy.user_roles.insert("dash".into(), "app_user".into());
        policy.path_rules.push(PathRule {
            principal: "role:viewer".into(),
            allow: vec!["files:write".into()],
            paths: vec!["sandbox/**".into()],
            services: vec![],
        });
        policy.deny.push(DenyRule {
            principal: "*".into(),
            caps: vec!["files:write".into(), "files:delete".into()],
            paths: vec!["production/**".into()],
            services: vec![],
            unless_role: Some("admin".into()),
        });

        let dir = std::env::temp_dir().join(format!("mlnb-perm-unit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("policy.json");
        std::fs::write(&file, serde_json::to_string_pretty(&policy).unwrap()).unwrap();

        let eng = PermissionEngine::open(&dir, Some(file), None, false).unwrap();
        assert!(eng.is_enforced());

        // Anonymous defaults to viewer: can read, cannot exec, can write ONLY in sandbox/**
        assert!(eng.authorize(&Principal::Anonymous, Cap::FilesRead, Some("README.md"), None).is_ok());
        assert!(eng.authorize(&Principal::Anonymous, Cap::KernelExec, None, None).is_err());
        assert!(eng.authorize(&Principal::Anonymous, Cap::FilesWrite, Some("README.md"), None).is_err());
        assert!(eng.authorize(&Principal::Anonymous, Cap::FilesWrite, Some("sandbox/note.mnb"), None).is_ok());

        // Analyst can write outside production/**, but explicit deny blocks production/**
        let analyst = Principal::User(AuthenticatedUser {
            username: "bob".into(),
            groups: vec!["analysts".into()],
            exp: 0,
            jti: "1".into(),
        });
        assert!(eng.authorize(&analyst, Cap::KernelExec, None, None).is_ok());
        assert!(eng.authorize(&analyst, Cap::FilesWrite, Some("notebooks/x.mnb"), None).is_ok());
        assert!(eng.authorize(&analyst, Cap::FilesWrite, Some("production/app.mini"), None).is_err());
        assert!(eng.authorize(&analyst, Cap::SecretsWrite, None, None).is_err());
        // Protected internal secrets file blocked for non-admin
        assert!(eng.authorize(&analyst, Cap::FilesRead, Some(".minilang-secrets.enc"), None).is_err());

        // Admin in wheel group bypasses unless_role="admin" deny and can access protected files
        let admin = Principal::User(AuthenticatedUser {
            username: "alice".into(),
            groups: vec!["wheel".into()],
            exp: 0,
            jti: "2".into(),
        });
        assert!(eng.authorize(&admin, Cap::FilesWrite, Some("production/app.mini"), None).is_ok());
        assert!(eng.authorize(&admin, Cap::SecretsWrite, None, None).is_ok());
        assert!(eng.authorize(&admin, Cap::AdminPolicy, None, None).is_ok());
        assert!(eng.authorize(&admin, Cap::FilesRead, Some(".minilang-secrets.enc"), None).is_ok());

        // app_user can view UIs, invoke scripts, and use services, but not read files or exec kernels
        let app_u = Principal::User(AuthenticatedUser {
            username: "dash".into(),
            groups: vec![],
            exp: 0,
            jti: "3".into(),
        });
        assert!(eng.authorize(&app_u, Cap::UiView, Some("uis/greeter.ui"), None).is_ok());
        assert!(eng.authorize(&app_u, Cap::ServicesUse, None, Some("taskboard")).is_ok());
        assert!(eng.authorize(&app_u, Cap::ServicesManage, None, Some("taskboard")).is_err());
        assert!(eng.authorize(&app_u, Cap::FilesRead, Some("scripts/greet.mini"), None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
