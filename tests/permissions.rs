mod common;

use common::TestServer;
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

// ============================================================================
// Pure-Rust HS256 JWT Minter for Multi-User / Multi-Group Integration Tests
// ============================================================================

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    let mut w = [0u32; 64];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[4 * i],
                chunk[4 * i + 1],
                chunk[4 * i + 2],
                chunk[4 * i + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA256_K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = [0u8; 32];
    for (i, word) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        k_block[..32].copy_from_slice(&sha256(key));
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = Vec::with_capacity(64 + data.len());
    let mut opad = [0u8; 64 + 32];
    for i in 0..64 {
        ipad.push(k_block[i] ^ 0x36);
        opad[i] = k_block[i] ^ 0x5c;
    }
    ipad.extend_from_slice(data);
    opad[64..].copy_from_slice(&sha256(&ipad));
    sha256(&opad)
}

fn b64url(input: &[u8]) -> String {
    const ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(ALPHA[((n >> 18) & 63) as usize] as char);
        out.push(ALPHA[((n >> 12) & 63) as usize] as char);
        out.push(ALPHA[((n >> 6) & 63) as usize] as char);
        out.push(ALPHA[(n & 63) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(ALPHA[((n >> 18) & 63) as usize] as char);
        out.push(ALPHA[((n >> 12) & 63) as usize] as char);
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(ALPHA[((n >> 18) & 63) as usize] as char);
        out.push(ALPHA[((n >> 12) & 63) as usize] as char);
        out.push(ALPHA[((n >> 6) & 63) as usize] as char);
    }
    out
}

fn mint_jwt(secret: &str, username: &str, groups: &[&str]) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    let hdr = serde_json::to_vec(&json!({"alg": "HS256", "typ": "JWT"})).unwrap();
    let claims = serde_json::to_vec(&json!({
        "sub": username,
        "groups": groups,
        "iat": now,
        "exp": now + 3600,
        "jti": uuid::Uuid::new_v4().to_string(),
        "typ": "access"
    }))
    .unwrap();
    let signing_input = format!("{}.{}", b64url(&hdr), b64url(&claims));
    let key = sha256(secret.as_bytes());
    let sig = hmac_sha256(&key, signing_input.as_bytes());
    format!("{}.{}", signing_input, b64url(&sig))
}

fn auth_req(
    srv: &TestServer,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&serde_json::Value>,
) -> common::HttpResp {
    let bearer = format!("Bearer {}", token);
    match body {
        Some(v) => {
            let bytes = serde_json::to_vec(v).unwrap();
            srv.req(
                method,
                path,
                &[
                    ("Authorization", bearer.as_str()),
                    ("Content-Type", "application/json"),
                ],
                &bytes,
            )
        }
        None => srv.req(method, path, &[("Authorization", bearer.as_str())], &[]),
    }
}

#[test]
fn test_default_role_viewer_enforces_readonly_across_endpoints() {
    let root = std::env::temp_dir().join(format!("mlnb_perm_viewer_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("uis")).unwrap();
    std::fs::create_dir_all(root.join("scripts")).unwrap();
    std::fs::write(root.join("notes.txt"), "hello viewer").unwrap();
    std::fs::write(
        root.join(".mlnb-permissions.json"),
        r#"{"default_role":"viewer"}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("uis/hello.ui"),
        r#"{"format":"minilang-ui","root":{"type":"text","value":"hi"}}"#,
    )
    .unwrap();
    std::fs::write(root.join("scripts/hi.mini"), "1 + 2\n").unwrap();
    std::fs::copy(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("sample_workspace/notebooks/cluster_demo.sqlite"),
        root.join("data.sqlite"),
    )
    .expect("copy sample sqlite db");

    let srv = TestServer::start_in_dir(root, &["--default-role", "viewer"]);

    // 1. Identity & info report enforced viewer policy
    let info = srv.get("/api/info").json();
    assert_eq!(info["permissions_enforced"], true);

    let me = srv.get("/api/permissions/me").json();
    assert_eq!(me["permissions"]["enforced"], true);
    assert_eq!(me["permissions"]["roles"], json!(["viewer"]));

    // 2. Allowed viewer reads: files, sqlite read-only, standalone UI
    let files = srv.get("/api/files?show_hidden=true").json();
    let names: Vec<&str> = files["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["name"].as_str())
        .collect();
    assert!(names.contains(&"notes.txt"));
    // Built-in protection hides internal policy file from non-admin listings!
    assert!(
        !names.contains(&".mlnb-permissions.json"),
        "policy file leaked: {:?}",
        names
    );

    assert_eq!(srv.get("/api/file?path=notes.txt").status, 200);
    let sec_file = srv.get("/api/file?path=.mlnb-permissions.json");
    assert_eq!(sec_file.status, 403);
    assert_eq!(sec_file.json()["code"], "permission_denied");

    let sql_ro = srv.post_json(
        "/api/sqlite/query",
        &json!({"path": "data.sqlite", "sql": "SELECT name FROM sqlite_master WHERE type='table'", "allow_write": false}),
    );
    assert_eq!(sql_ro.status, 200, "{}", sql_ro.text());

    let nb_sql_ro = srv.post_json(
        "/api/notebook/sql",
        &json!({"db": "data.sqlite", "sql": "SELECT count(*) AS n FROM sqlite_master", "allow_write": false}),
    );
    assert_eq!(nb_sql_ro.status, 200, "{}", nb_sql_ro.text());

    // Read-only SQL cell attempting to assign into a kernel requires kernel:exec -> 403!
    let nb_sql_assign = srv.post_json(
        "/api/notebook/sql",
        &json!({"db": "data.sqlite", "sql": "SELECT 1", "allow_write": false, "assign_var": "rows"}),
    );
    assert_eq!(nb_sql_assign.status, 403);
    assert_eq!(nb_sql_assign.json()["capability"], "kernel:exec");

    assert_eq!(srv.get("/ui/hello").status, 200);

    // 3. Denied viewer mutations & privileged APIs -> 403 permission_denied
    let put_file = srv.put_json(
        "/api/file",
        &json!({"path": "notes.txt", "content": "hacked"}),
    );
    assert_eq!(put_file.status, 403);
    assert_eq!(put_file.json()["capability"], "files:write");

    let del_file = srv.delete("/api/file?path=notes.txt");
    assert_eq!(del_file.status, 403);
    assert_eq!(del_file.json()["capability"], "files:delete");

    let sql_rw = srv.post_json(
        "/api/sqlite/query",
        &json!({"path": "data.sqlite", "sql": "CREATE TABLE nope (id INT)", "allow_write": true}),
    );
    assert_eq!(sql_rw.status, 403);
    assert_eq!(sql_rw.json()["capability"], "sql:write");

    let mk_kernel = srv.post_json("/api/kernels", &json!({"id": "k1", "language": "minilang"}));
    assert_eq!(mk_kernel.status, 403);
    assert_eq!(mk_kernel.json()["capability"], "kernel:exec");

    let inv = srv.post_json("/invoke/hi", &json!({}));
    assert_eq!(inv.status, 403);
    assert_eq!(inv.json()["capability"], "invoke:call");

    assert_eq!(srv.get("/api/secrets").status, 403);
    assert_eq!(srv.get("/api/jobs").status, 403);
    assert_eq!(srv.get("/api/schedules").status, 403);
    assert_eq!(
        srv.post_json("/api/services", &json!({"script": "scripts/hi.mini"})).status,
        403
    );
    assert_eq!(srv.get("/api/permissions/policy").status, 403);
}

#[test]
fn test_multi_user_jwt_rbac_path_rules_explicit_deny_and_hot_reload() {
    let root = std::env::temp_dir().join(format!("mlnb_perm_rbac_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("sandbox")).unwrap();
    std::fs::create_dir_all(root.join("production")).unwrap();
    std::fs::create_dir_all(root.join("reports")).unwrap();
    std::fs::create_dir_all(root.join("uis")).unwrap();
    std::fs::create_dir_all(root.join("scripts/public")).unwrap();
    std::fs::create_dir_all(root.join("scripts/private")).unwrap();

    std::fs::write(root.join("notes.txt"), "top secret notes").unwrap();
    std::fs::write(root.join("production/app.mini"), "1\n").unwrap();
    std::fs::write(
        root.join("uis/hello.ui"),
        r#"{"format":"minilang-ui","root":{"type":"text","value":"hi"}}"#,
    )
    .unwrap();
    std::fs::write(root.join("scripts/public/ping.mini"), "\"pong\"\n").unwrap();
    std::fs::write(root.join("scripts/private/secret.mini"), "\"classified\"\n").unwrap();

    let policy_path = root.join("custom-policy.json");
    let policy_json = json!({
        "default_role": "viewer",
        "group_roles": {
            "appusers": "app_user",
            "devs": "developer"
        },
        "user_roles": {
            "rootadmin": "admin",
            "alice": "analyst"
        },
        "path_rules": [
            {
                "principal": "role:viewer",
                "allow": ["files:write"],
                "paths": ["sandbox/**"]
            },
            {
                "principal": "role:app_user",
                "allow": ["invoke:call"],
                "paths": ["scripts/public/**"]
            }
        ],
        "deny": [
            {
                "principal": "*",
                "caps": ["files:write", "files:delete", "sql:write", "invoke:call"],
                "paths": ["production/**"],
                "unless_role": "admin"
            },
            {
                "principal": "role:app_user",
                "caps": ["invoke:call"],
                "paths": ["scripts/private/**"]
            }
        ]
    });
    std::fs::write(&policy_path, serde_json::to_string_pretty(&policy_json).unwrap()).unwrap();

    let secret = "phase1-rbac-test-secret";
    let srv = TestServer::start_in_dir(
        root,
        &[
            "--require-login",
            "--auth-secret",
            secret,
            "--permissions-file",
            policy_path.to_str().unwrap(),
        ],
    );

    let bob_tok = mint_jwt(secret, "bob", &[]); // default -> viewer
    let carol_tok = mint_jwt(secret, "carol", &["appusers"]); // app_user
    let alice_tok = mint_jwt(secret, "alice", &[]); // analyst
    let dave_tok = mint_jwt(secret, "dave", &["devs"]); // developer
    let admin_tok = mint_jwt(secret, "rootadmin", &[]); // admin

    // 1. Unauthenticated request is rejected with 401
    assert_eq!(srv.get("/api/files").status, 401);

    // 2. bob (viewer): path_rules grant files:write ONLY inside sandbox/**
    let bob_me = auth_req(&srv, "GET", "/api/permissions/me", &bob_tok, None).json();
    assert_eq!(bob_me["permissions"]["roles"], json!(["viewer"]));

    let bob_write_sandbox = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &bob_tok,
        Some(&json!({"path": "sandbox/draft.txt", "content": "ok"})),
    );
    assert_eq!(bob_write_sandbox.status, 200, "{}", bob_write_sandbox.text());

    let bob_write_other = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &bob_tok,
        Some(&json!({"path": "reports/out.txt", "content": "nope"})),
    );
    assert_eq!(bob_write_other.status, 403);

    // 3. carol (app_user via group): UI + public invoke allowed, private invoke & file reads denied
    assert_eq!(auth_req(&srv, "GET", "/ui/hello", &carol_tok, None).status, 200);

    let carol_pub = auth_req(
        &srv,
        "POST",
        "/invoke/scripts/public/ping.mini",
        &carol_tok,
        Some(&json!({})),
    );
    assert_eq!(carol_pub.status, 200, "{}", carol_pub.text());

    let carol_priv = auth_req(
        &srv,
        "POST",
        "/invoke/scripts/private/secret.mini",
        &carol_tok,
        Some(&json!({})),
    );
    assert_eq!(carol_priv.status, 403);

    assert_eq!(
        auth_req(&srv, "GET", "/api/file?path=notes.txt", &carol_tok, None).status,
        403
    );

    // 4. alice (analyst): can execute kernels & write reports, denied secrets & denied production/**
    let alice_k = auth_req(
        &srv,
        "POST",
        "/api/kernels",
        &alice_tok,
        Some(&json!({"session_id": "alice-k", "language": "minilang"})),
    );
    assert_eq!(alice_k.status, 200, "{}", alice_k.text());

    let alice_rep = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &alice_tok,
        Some(&json!({"path": "reports/q1.txt", "content": "ok"})),
    );
    assert_eq!(alice_rep.status, 200);

    assert_eq!(
        auth_req(&srv, "GET", "/api/secrets", &alice_tok, None).status,
        403
    );

    let alice_prod = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &alice_tok,
        Some(&json!({"path": "production/app.mini", "content": "2\n"})),
    );
    assert_eq!(alice_prod.status, 403);

    // 5. dave (developer via group): can read secrets, denied production/**, denied admin policy API
    assert_eq!(
        auth_req(&srv, "GET", "/api/secrets", &dave_tok, None).status,
        200
    );

    let dave_prod = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &dave_tok,
        Some(&json!({"path": "production/app.mini", "content": "3\n"})),
    );
    assert_eq!(dave_prod.status, 403);

    assert_eq!(
        auth_req(&srv, "GET", "/api/permissions/policy", &dave_tok, None).status,
        403
    );

    // 6. rootadmin (admin): bypasses unless_role=["admin"], uses simulator, and hot-reloads policy!
    let admin_prod = auth_req(
        &srv,
        "PUT",
        "/api/file",
        &admin_tok,
        Some(&json!({"path": "production/app.mini", "content": "42\n"})),
    );
    assert_eq!(admin_prod.status, 200);

    let sim = auth_req(
        &srv,
        "POST",
        "/api/permissions/check",
        &admin_tok,
        Some(&json!({
            "username": "dave",
            "groups": ["devs"],
            "capability": "files:write",
            "path": "production/app.mini"
        })),
    );
    assert_eq!(sim.status, 200);
    let sim_j = sim.json();
    assert_eq!(sim_j["decision"]["allowed"], false);
    assert_eq!(sim_j["decision"]["roles"], json!(["developer"]));

    // Hot-reload policy via PUT /api/permissions/policy to promote bob -> developer
    let mut updated = policy_json.clone();
    updated["user_roles"]["bob"] = json!("developer");
    let put_pol = auth_req(
        &srv,
        "PUT",
        "/api/permissions/policy",
        &admin_tok,
        Some(&updated),
    );
    assert_eq!(put_pol.status, 200, "{}", put_pol.text());

    // Immediately bob has developer role and can read /api/secrets without restart!
    assert_eq!(
        auth_req(&srv, "GET", "/api/secrets", &bob_tok, None).status,
        200
    );
    let bob_me_after = auth_req(&srv, "GET", "/api/permissions/me", &bob_tok, None).json();
    assert_eq!(bob_me_after["permissions"]["roles"], json!(["developer"]));
}
