mod common;

use common::TestServer;
use serde_json::json;

#[test]
fn test_deploy_apps_public_access_scoped_api_keys_cors_rate_limit_and_default_app() {
    let root = std::env::temp_dir().join(format!("mlnb_deploy_e2e_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root.join("scripts")).unwrap();
    std::fs::create_dir_all(root.join("uis")).unwrap();

    std::fs::write(
        root.join("scripts/greet.mini"),
        r#"
fun shout(who) do
    ret 'HELLO {who}!'
end
let who := Params["name"] or "World"
let n := Params["count"] or 1
{"greeting" is 'Hello, {who}!', "count" is n}
"#,
    )
    .unwrap();

    std::fs::write(
        root.join("scripts/admin_only.mini"),
        r#"{"secret_op" is "executed"}"#,
    )
    .unwrap();

    std::fs::write(
        root.join("uis/greeter.ui"),
        r#"ui::show(ui::card("Greeter App", ui::text("Hello public world")))"#,
    )
    .unwrap();

    std::fs::write(
        root.join("uis/private_panel.ui"),
        r#"ui::show(ui::card("Private Panel", ui::text("Staff only")))"#,
    )
    .unwrap();

    // Phase 1: Configure deployed apps & scoped API keys via management API (unauthenticated setup)
    let (app_key, invoke_key, files_key, admin_key, revoke_key, revoke_key_id, disk_cfg) = {
        let srv = TestServer::start_in_dir(root.clone(), &[]);

        // 1. Public UI app with allowlisted script & service
        let ui_app = srv.post_json(
            "/api/deploy/apps",
            &json!({
                "slug": "greeter",
                "name": "Public Greeter",
                "description": "Public UI demo",
                "kind": "ui",
                "target": "uis/greeter.ui",
                "visibility": "public",
                "hide_workbench_chrome": true,
                "allowed_scripts": ["scripts/greet.mini"],
                "allowed_services": ["demo_svc"]
            }),
        );
        assert_eq!(ui_app.status, 200, "{}", ui_app.text());
        assert_eq!(ui_app.json()["app"]["slug"], "greeter");

        // 2. Public API app with GET+POST, CORS, and rate limit
        let api_app = srv.post_json(
            "/api/deploy/apps",
            &json!({
                "slug": "greet-api",
                "name": "Greet API",
                "description": "Public REST endpoint",
                "kind": "api",
                "target": "scripts/greet.mini",
                "visibility": "public",
                "allow_get_invoke": true,
                "cors_origins": ["https://johnwesthoff.com"],
                "rate_limit_per_min": 4
            }),
        );
        assert_eq!(api_app.status, 200, "{}", api_app.text());

        // 3. API-Key protected API app
        let key_app = srv.post_json(
            "/api/deploy/apps",
            &json!({
                "slug": "partner-api",
                "name": "Partner API",
                "kind": "api",
                "target": "scripts/greet.mini",
                "visibility": "api_key",
                "allow_get_invoke": true,
                "function": "shout"
            }),
        );
        assert_eq!(key_app.status, 200, "{}", key_app.text());

        // 4. Private UI app (PAM / admin only)
        let priv_app = srv.post_json(
            "/api/deploy/apps",
            &json!({
                "slug": "staff",
                "name": "Staff Panel",
                "kind": "ui",
                "target": "uis/private_panel.ui",
                "visibility": "private"
            }),
        );
        assert_eq!(priv_app.status, 200, "{}", priv_app.text());

        // Create scoped API keys
        let k1 = srv
            .post_json(
                "/api/access/keys",
                &json!({"name": "Partner Key", "scopes": ["app:partner-api"]}),
            )
            .json();
        let k2 = srv
            .post_json(
                "/api/access/keys",
                &json!({"name": "Script Key", "scopes": ["invoke:scripts/admin_only.mini"]}),
            )
            .json();
        let k3 = srv
            .post_json(
                "/api/access/keys",
                &json!({"name": "Files Read Key", "scopes": ["files:read"]}),
            )
            .json();
        let k4 = srv
            .post_json(
                "/api/access/keys",
                &json!({"name": "Admin Automation", "scopes": ["admin"]}),
            )
            .json();
        let k5 = srv
            .post_json(
                "/api/access/keys",
                &json!({"name": "Temp Key", "scopes": ["app:partner-api"]}),
            )
            .json();

        // Confirm plaintext keys are never stored in .minilang-deploy.json
        let disk_cfg = std::fs::read_to_string(root.join(".minilang-deploy.json")).unwrap();
        assert!(!disk_cfg.contains(k1["key"].as_str().unwrap()));
        assert!(!disk_cfg.contains(k4["key"].as_str().unwrap()));

        (
            k1["key"].as_str().unwrap().to_string(),
            k2["key"].as_str().unwrap().to_string(),
            k3["key"].as_str().unwrap().to_string(),
            k4["key"].as_str().unwrap().to_string(),
            k5["key"].as_str().unwrap().to_string(),
            k5["api_key"]["id"].as_str().unwrap().to_string(),
            disk_cfg,
        )
    };

    // Phase 2: Start a fresh server in a new workspace directory pre-populated with the persisted
    // `.minilang-deploy.json` (TestServer::drop removes Phase 1's temp dir), with --require-login
    // and --default-app greeter to verify persistence & strict enforcement.
    let root2 = std::env::temp_dir().join(format!("mlnb_deploy_e2e_p2_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(root2.join("scripts")).unwrap();
    std::fs::create_dir_all(root2.join("uis")).unwrap();
    std::fs::write(root2.join(".minilang-deploy.json"), &disk_cfg).unwrap();
    std::fs::write(
        root2.join("scripts/greet.mini"),
        r#"
fun shout(who) do
    ret 'HELLO {who}!'
end
let who := Params["name"] or "World"
let n := Params["count"] or 1
{"greeting" is 'Hello, {who}!', "count" is n}
"#,
    )
    .unwrap();
    std::fs::write(
        root2.join("scripts/admin_only.mini"),
        r#"{"secret_op" is "executed"}"#,
    )
    .unwrap();
    std::fs::write(
        root2.join("uis/greeter.ui"),
        r#"ui::show(ui::card("Greeter App", ui::text("Hello public world")))"#,
    )
    .unwrap();
    std::fs::write(
        root2.join("uis/private_panel.ui"),
        r#"ui::show(ui::card("Private Panel", ui::text("Staff only")))"#,
    )
    .unwrap();

    let srv = TestServer::start_in_dir(
        root2,
        &[
            "--require-login",
            "--auth-secret",
            "deploy-e2e-secret",
            "--default-app",
            "greeter",
        ],
    );

    // 1. --default-app redirects unauthenticated GET / -> /apps/greeter, while /workbench stays accessible
    let root_redir = srv.get("/");
    assert_eq!(root_redir.status, 307);
    assert_eq!(
        root_redir.headers.get("location").map(|s| s.as_str()),
        Some("/apps/greeter")
    );
    assert_eq!(srv.get("/workbench").status, 200);
    assert_eq!(srv.get("/?workbench=1").status, 200);

    // 2. Public catalog (/apps) exposes ONLY enabled public apps and never leaks internal paths
    let cat_json = srv.get("/apps");
    assert_eq!(cat_json.status, 200);
    let cat_body = cat_json.text();
    assert!(cat_body.contains("greeter") && cat_body.contains("greet-api"));
    assert!(!cat_body.contains("partner-api"));
    assert!(!cat_body.contains("staff"));
    assert!(!cat_body.contains("uis/greeter.ui"));

    let cat_html = srv.req("GET", "/apps", &[("Accept", "text/html")], &[]);
    assert_eq!(cat_html.status, 200);
    assert!(cat_html.text().contains("Public Greeter"));

    // 3. Public UI app renders without login and hides workbench chrome
    let ui_resp = srv.get("/apps/greeter");
    assert_eq!(ui_resp.status, 200, "{}", ui_resp.text());
    let ui_html = ui_resp.text();
    assert!(ui_html.contains("MinijsUI.mount"));
    assert!(ui_html.contains("<title>Public Greeter</title>"));
    assert!(!ui_html.contains("Back to Minilang Notebook"));

    // Direct /ui/uis/greeter.ui also respects public policy
    assert_eq!(srv.get("/ui/uis/greeter.ui").status, 200);
    // Private /ui/uis/private_panel.ui remains protected
    assert_eq!(srv.get("/ui/uis/private_panel.ui").status, 401);

    // 4. Public UI allowlisted script works anonymously; non-allowlisted script is blocked with 401
    let pub_inv = srv.post_json(
        "/invoke/scripts/greet.mini",
        &json!({"params": {"name": {"type": "string", "value": "Visitor"}}}),
    );
    assert_eq!(pub_inv.status, 200, "{}", pub_inv.text());
    assert_eq!(
        pub_inv.json()["result"]["value"]["greeting"]["value"],
        "Hello, Visitor!"
    );

    let blocked_inv = srv.post_json("/invoke/scripts/admin_only.mini", &json!({}));
    assert_eq!(blocked_inv.status, 401);

    // Non-allowlisted service control remains blocked (401); allowlisted service status check passes auth (404 since not running)
    assert_eq!(srv.get("/api/services/demo_svc").status, 404);
    assert_eq!(srv.post_json("/api/services/demo_svc/stop", &json!({})).status, 401);
    assert_eq!(srv.get("/api/services/other_svc").status, 401);

    // 5. Public API app: plain JSON POST, GET query params, CORS preflight & headers, and rate limit
    let preflight = srv.req(
        "OPTIONS",
        "/apps/greet-api",
        &[("Origin", "https://johnwesthoff.com")],
        &[],
    );
    assert_eq!(preflight.status, 204);
    assert_eq!(
        preflight
            .headers
            .get("access-control-allow-origin")
            .map(|s| s.as_str()),
        Some("https://johnwesthoff.com")
    );
    // Disallowed origin gets 403 on preflight
    let bad_preflight = srv.req(
        "OPTIONS",
        "/apps/greet-api",
        &[("Origin", "https://evil.example")],
        &[],
    );
    assert_eq!(bad_preflight.status, 403);

    // Hit 1: Plain JSON POST with Origin
    let post_plain = srv.req(
        "POST",
        "/apps/greet-api",
        &[
            ("Content-Type", "application/json"),
            ("Origin", "https://johnwesthoff.com"),
        ],
        br#"{"name":"Ada","count":3}"#,
    );
    assert_eq!(post_plain.status, 200, "{}", post_plain.text());
    assert_eq!(
        post_plain
            .headers
            .get("access-control-allow-origin")
            .map(|s| s.as_str()),
        Some("https://johnwesthoff.com")
    );
    let pj = post_plain.json();
    assert_eq!(pj["ok"], true);
    assert_eq!(pj["app"], "greet-api");
    assert_eq!(pj["data"]["greeting"], "Hello, Ada!");
    assert_eq!(pj["data"]["count"], 3);

    // Hit 2: GET invoke with query parameters
    let get_inv = srv.get("/apps/greet-api?name=Jeff&count=7");
    assert_eq!(get_inv.status, 200, "{}", get_inv.text());
    assert_eq!(get_inv.json()["data"]["greeting"], "Hello, Jeff!");
    assert_eq!(get_inv.json()["data"]["count"], 7);

    // Hits 3 & 4 succeed; Hit 5 hits rate_limit_per_min = 4 -> 429 Too Many Requests
    assert_eq!(srv.get("/apps/greet-api?name=A").status, 200);
    assert_eq!(srv.get("/apps/greet-api?name=B").status, 200);
    let rl = srv.get("/apps/greet-api?name=C");
    assert_eq!(rl.status, 429, "{}", rl.text());
    assert!(rl.headers.contains_key("retry-after"));

    // 6. Scoped API keys enforcement
    // Anonymous rejected on api_key app
    assert_eq!(srv.post_json("/apps/partner-api", &json!({})).status, 401);

    // Wrong scope returns 403 insufficient_scope
    let wrong_scope = srv.req(
        "POST",
        "/apps/partner-api",
        &[
            ("Content-Type", "application/json"),
            ("X-API-Key", &files_key),
        ],
        br#"{"args":["Ada"]}"#,
    );
    assert_eq!(wrong_scope.status, 403, "{}", wrong_scope.text());
    assert_eq!(wrong_scope.json()["code"], "insufficient_scope");

    // Matching key works via X-API-Key, Authorization: Bearer, and ?api_key=
    let ok_hdr = srv.req(
        "POST",
        "/apps/partner-api",
        &[
            ("Content-Type", "application/json"),
            ("X-API-Key", &app_key),
        ],
        br#"{"args":["Partner"]}"#,
    );
    assert_eq!(ok_hdr.status, 200, "{}", ok_hdr.text());
    assert_eq!(ok_hdr.json()["data"], "HELLO Partner!");

    let bearer_val = format!("Bearer {}", app_key);
    let ok_bearer = srv.req(
        "POST",
        "/apps/partner-api",
        &[
            ("Content-Type", "application/json"),
            ("Authorization", &bearer_val),
        ],
        br#"{"args":["BearerUser"]}"#,
    );
    assert_eq!(ok_bearer.status, 200, "{}", ok_bearer.text());
    assert_eq!(ok_bearer.json()["data"], "HELLO BearerUser!");

    // Script-scoped key invokes admin_only.mini but cannot read /api/secrets
    let ok_script_key = srv.req(
        "POST",
        "/invoke/scripts/admin_only.mini",
        &[
            ("Content-Type", "application/json"),
            ("X-API-Key", &invoke_key),
        ],
        b"{}",
    );
    assert_eq!(ok_script_key.status, 200, "{}", ok_script_key.text());
    assert_eq!(
        srv.req("GET", "/api/secrets", &[("X-API-Key", &invoke_key)], &[])
            .status,
        403
    );

    // files:read key reads files list, blocked from mutating or reading secrets
    assert_eq!(
        srv.req("GET", "/api/files", &[("X-API-Key", &files_key)], &[])
            .status,
        200
    );
    assert_eq!(
        srv.req("GET", "/api/secrets", &[("X-API-Key", &files_key)], &[])
            .status,
        403
    );

    // Private app rejects anonymous and non-admin API key, accepts admin API key
    let priv_html_redir = srv.req("GET", "/apps/staff", &[("Accept", "text/html")], &[]);
    assert_eq!(priv_html_redir.status, 307);
    assert!(priv_html_redir
        .headers
        .get("location")
        .unwrap()
        .starts_with("/?next=/apps/staff"));
    assert_eq!(
        srv.req("GET", "/apps/staff", &[("X-API-Key", &app_key)], &[])
            .status,
        403
    );
    assert_eq!(
        srv.req("GET", "/apps/staff", &[("X-API-Key", &admin_key)], &[])
            .status,
        200
    );

    // 7. Pausing/revoking an API key immediately rejects it with 401 api_key_revoked
    assert_eq!(
        srv.req(
            "POST",
            &format!("/api/access/keys/{}/toggle", revoke_key_id),
            &[("X-API-Key", &admin_key)],
            &[],
        )
        .status,
        200
    );
    let revoked_resp = srv.req(
        "POST",
        "/apps/partner-api",
        &[
            ("Content-Type", "application/json"),
            ("X-API-Key", &revoke_key),
        ],
        br#"{"args":["No"]}"#,
    );
    assert_eq!(revoked_resp.status, 401, "{}", revoked_resp.text());
    assert_eq!(revoked_resp.json()["code"], "api_key_revoked");

    // 8. Pausing a public app immediately disables anonymous access
    assert_eq!(
        srv.req(
            "POST",
            "/api/deploy/apps/greeter/toggle",
            &[("X-API-Key", &admin_key)],
            &[],
        )
        .status,
        200
    );
    assert_eq!(srv.get("/apps/greeter").status, 401);
    assert_eq!(
        srv.req("GET", "/apps/greeter", &[("X-API-Key", &admin_key)], &[])
            .status,
        503
    );

    drop(srv);
    let _ = std::fs::remove_dir_all(&root);
}
