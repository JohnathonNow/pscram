mod common;

use common::TestServer;
use serde_json::json;

#[test]
fn test_sql_cells_and_cross_language_variable_passing() {
    let srv = TestServer::start(&[]);

    // 1. Create a Minilang kernel + a Rust sibling kernel for a single polyglot notebook
    srv.create_kernel("poly-ml", "minilang");
    srv.create_kernel("poly-rs", "rust");

    // 2. Seed a workspace SQLite database via a SQL cell with allow_write=true (multi-statement DDL + DML)
    let seed_res = srv.post_json(
        "/api/notebook/sql",
        &json!({
            "db": "data/sales.sqlite",
            "allow_write": true,
            "sql": "CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT, amount REAL, units INTEGER);\
                    INSERT INTO sales (region, amount, units) VALUES \
                    ('North', 500.0, 10), ('South', 150.0, 5), ('West', 800.0, 20);"
        }),
    );
    assert_eq!(seed_res.status, 200, "seed failed: {}", seed_res.text());
    let seed_json = seed_res.json();
    assert!(seed_json["error"].is_null(), "seed sql error: {:?}", seed_json["error"]);

    // 3. Verify GET /api/sqlite/list discovers the newly created workspace SQLite DB
    let list_res = srv.get("/api/sqlite/list").json();
    assert_eq!(list_res["ok"], true);
    let dbs = list_res["databases"].as_array().unwrap();
    assert!(
        dbs.iter().any(|d| d.as_str() == Some("data/sales.sqlite")),
        "expected data/sales.sqlite in {:?}",
        dbs
    );

    // 4. Verify read-only SQL cell rejects writes when allow_write=false
    let ro_err = srv
        .post_json(
            "/api/notebook/sql",
            &json!({
                "db": "data/sales.sqlite",
                "allow_write": false,
                "sql": "DELETE FROM sales;"
            }),
        )
        .json();
    assert!(!ro_err["error"].is_null(), "expected read-only SqlError");
    assert_eq!(ro_err["error"]["error_type"], "SqlError");

    // 5. Define a filter variable in Minilang, then run a parameterized SQL cell (:min_amt)
    //    that binds its result rows to `filtered_rows` in BOTH Minilang and Rust kernels!
    let ml_def = srv.eval("poly-ml", "let min_amt := 300\nlet tag := \"high\"");
    assert!(ml_def["error"].is_null(), "ml error: {:?}", ml_def["error"]);

    let sql_res = srv
        .post_json(
            "/api/notebook/sql",
            &json!({
                "db": "data/sales.sqlite",
                "sql": "SELECT region, amount, units FROM sales WHERE amount >= :min_amt ORDER BY amount DESC",
                "assign_var": "filtered_rows",
                "from_kernel_ids": ["poly-ml"],
                "target_kernel_ids": ["poly-ml", "poly-rs"]
            }),
        )
        .json();
    assert!(sql_res["error"].is_null(), "sql query error: {:?}", sql_res["error"]);
    assert_eq!(sql_res["row_count"], 2);
    assert_eq!(sql_res["assigned_var"], "filtered_rows");
    assert_eq!(sql_res["bound_targets"], 2);
    // Verify interactive table display item was generated
    let displays = sql_res["displays"].as_array().unwrap();
    assert_eq!(displays.len(), 1);
    assert_eq!(displays[0]["mime"], "application/vnd.minilang.table+json");

    // 6. Verify Minilang immediately sees `filtered_rows` as a native list of maps
    let ml_check = srv.eval(
        "poly-ml",
        "let total := sum(filtered_rows, fun(r) r[\"amount\"])\n{\"n\" is filtered_rows:count, \"top\" is filtered_rows[1][\"region\"], \"total\" is total}",
    );
    assert!(ml_check["error"].is_null(), "ml check error: {:?}", ml_check["error"]);
    let ml_repr = ml_check["results"].as_array().unwrap().last().unwrap()["repr"]
        .as_str()
        .unwrap();
    assert!(ml_repr.contains("n is 2"), "{}", ml_repr);
    assert!(ml_repr.contains("top is West"), "{}", ml_repr);
    assert!(ml_repr.contains("total is 1300"), "{}", ml_repr);

    // 7. Sync Minilang vars -> Rust kernel (`sync-vars`), crunch SQL rows + Minilang vars in Rust,
    //    and export computed results back via `export_var(...)`!
    let sync_to_rs = srv
        .post_json(
            "/api/kernels/poly-rs/sync-vars",
            &json!({ "from_kernel_id": "poly-ml" }),
        )
        .json();
    assert_eq!(sync_to_rs["ok"], true);
    assert!(sync_to_rs["synced"].as_u64().unwrap() >= 3);

    let rs_eval = srv.eval(
        "poly-rs",
        r#"
let rows = params.get_list("filtered_rows").expect("filtered_rows missing");
let tag = params.get_str("tag").unwrap_or("");
let mut rev = 0.0_f64;
let mut units = 0_i64;
for r in rows {
    rev += r.get("amount").and_then(Value::as_real).unwrap_or(0.0);
    units += r.get("units").and_then(Value::as_int).unwrap_or(0);
}
export_var("rust_rev", rev);
export_var("rust_units", units);
export_var("rust_label", format!("{}:{}", tag, rows.len()));
println!("RS_OK rev={} units={} label={}:{}", rev, units, tag, rows.len());
"#,
    );
    assert!(rs_eval["error"].is_null(), "rust eval error: {:?}", rs_eval["error"]);
    assert!(
        rs_eval["stdout"]
            .as_str()
            .unwrap_or("")
            .contains("RS_OK rev=1300 units=30 label=high:2"),
        "unexpected rust stdout: {:?}",
        rs_eval["stdout"]
    );

    // 8. Sync Rust exported vars -> Minilang kernel and verify Minilang can use them directly!
    let sync_to_ml = srv
        .post_json(
            "/api/kernels/poly-ml/sync-vars",
            &json!({ "from_kernel_id": "poly-rs" }),
        )
        .json();
    assert_eq!(sync_to_ml["ok"], true);
    assert_eq!(sync_to_ml["synced"], 3);

    let ml_after = srv.eval(
        "poly-ml",
        r#"{"rev" is rust_rev, "units" is rust_units, "label" is rust_label}"#,
    );
    assert!(ml_after["error"].is_null(), "ml after error: {:?}", ml_after["error"]);
    let after_repr = ml_after["results"].as_array().unwrap().last().unwrap()["repr"]
        .as_str()
        .unwrap();
    assert!(after_repr.contains("rev is 1300"), "{}", after_repr);
    assert!(after_repr.contains("units is 30"), "{}", after_repr);
    assert!(after_repr.contains("label is high:2"), "{}", after_repr);

    // 9. Verify `:memory:` SQL cell works without creating any disk file
    let mem_sql = srv
        .post_json(
            "/api/notebook/sql",
            &json!({
                "db": ":memory:",
                "sql": "SELECT :rust_units * 2 AS doubled, :rust_label AS lbl",
                "from_kernel_ids": ["poly-ml"]
            }),
        )
        .json();
    assert!(mem_sql["error"].is_null(), "mem sql error: {:?}", mem_sql["error"]);
    assert_eq!(mem_sql["row_count"], 1);
    let tbl_data: serde_json::Value =
        serde_json::from_str(mem_sql["displays"][0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(tbl_data["rows"][0][0], 60);
    assert_eq!(tbl_data["rows"][0][1], "high:2");

    // 10. Verify sample_workspace/notebooks/polyglot_sql_rust.mnb parses as valid NotebookDocument
    let sample_raw = std::fs::read_to_string("sample_workspace/notebooks/polyglot_sql_rust.mnb").unwrap();
    let sample_doc: serde_json::Value = serde_json::from_str(&sample_raw).unwrap();
    let cells = sample_doc["cells"].as_array().unwrap();
    assert!(cells.iter().any(|c| c["language"] == "sql"));
    assert!(cells.iter().any(|c| c["language"] == "rust"));
}
