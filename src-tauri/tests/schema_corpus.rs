//! The served input schemas (draft 2020-12, via `jsonschema`) and the serde + `validate()` path the
//! shim and app actually use must accept and reject exactly the same arguments.

use serde_json::{json, Value};
use shrike_lib::mcp::types::{check_args, SCHEMAS};

fn schema_accepts(tool: &str, args: &Value) -> bool {
    let (_, input, _) = SCHEMAS.iter().find(|s| s.0 == tool).unwrap();
    let schema: Value = serde_json::from_str(input).unwrap();
    jsonschema::draft202012::new(&schema).unwrap().is_valid(args)
}

fn serde_accepts(tool: &str, args: &Value) -> bool {
    check_args(tool, args).unwrap().is_ok()
}

#[test]
fn schema_and_serde_agree() {
    let id = "0b9e2b4c-6d1f-4c8e-9a51-2f0d6c1e7a33";
    let range = json!({"from": 0, "to": 1, "insert": "x"});
    let text = json!({"oldText": "a", "newText": "b"});
    let edit = |edits: Value| json!({"documentId": id, "revision": 3, "edits": edits});
    let cases: Vec<(&str, Value, bool)> = vec![
        // get_document
        ("get_document", json!({}), true),
        ("get_document", json!({"from": 0}), true),
        ("get_document", json!({"from": 1.0}), true),
        ("get_document", json!({"from": 1.5}), false),
        ("get_document", json!({"from": 5, "maxLength": 2}), true),
        ("get_document", json!({"maxLength": 32000}), true),
        ("get_document", json!({"maxLength": 1}), false),
        ("get_document", json!({"maxLength": 0}), false),
        ("get_document", json!({"maxLength": 32001}), false),
        ("get_document", json!({"from": -1}), false),
        ("get_document", json!({"from": "1"}), false),
        ("get_document", json!({"from": null}), false),
        ("get_document", json!({"maxLength": null}), false),
        ("get_document", json!({"revision": null}), false),
        ("get_document", json!({"documentId": null}), false),
        ("get_document", json!({"revision": 3}), false),
        ("get_document", json!({"documentId": "x"}), false),
        ("get_document", json!({"documentId": "x", "revision": 3}), true),
        ("get_document", json!({"documentId": "x", "revision": -3}), false),
        ("get_document", json!({"documentId": 1, "revision": 3}), false),
        ("get_document", json!({"extra": 1}), false),
        ("get_document", json!([]), false),
        // edit_document
        ("edit_document", edit(json!([range.clone()])), true),
        ("edit_document", json!({"documentId": id, "revision": 3.0, "edits": [{"from": 0.0, "to": 2.0, "insert": ""}]}), true),
        ("edit_document", edit(json!([{"from": 0.5, "to": 2, "insert": ""}])), false),
        ("get_document", json!({"maxLength": 2.0e3}), true),
        ("get_document", json!({"maxLength": 1e10}), false),
        ("edit_document", edit(json!([text.clone()])), true),
        ("edit_document", edit(json!([text.clone(), range.clone()])), true),
        ("edit_document", edit(json!([])), false),
        ("edit_document", edit(json!(vec![range.clone(); 100])), true),
        ("edit_document", edit(json!(vec![range.clone(); 101])), false),
        ("edit_document", edit(json!([{"oldText": "a", "newText": "b", "from": 1}])), false),
        ("edit_document", edit(json!([{"oldText": "", "newText": "b"}])), false),
        ("edit_document", edit(json!([{"oldText": "a"}])), false),
        ("edit_document", edit(json!([{"from": 0, "to": 1}])), false),
        ("edit_document", edit(json!([{"from": -1, "to": 1, "insert": ""}])), false),
        ("edit_document", edit(json!([{"from": 0, "to": 1, "insert": null}])), false),
        ("edit_document", edit(json!([{"from": 0, "to": 1, "insert": "", "oldText": "a"}])), false),
        ("edit_document", edit(json!([{"oldText": "a", "newText": 1}])), false),
        ("edit_document", edit(json!([1])), false),
        ("edit_document", edit(json!([[0, 1, "x"]])), false),
        ("edit_document", edit(json!([["a", "b"]])), false),
        ("edit_document", edit(json!({"from": 0})), false),
        ("edit_document", json!({"documentId": id, "edits": [range.clone()]}), false),
        ("edit_document", json!({"revision": 0, "edits": [range.clone()]}), false),
        ("edit_document", json!({"documentId": id, "revision": 0}), false),
        ("edit_document", json!({"documentId": id, "revision": 0, "edits": [range.clone()], "x": 1}), false),
        ("edit_document", json!({"documentId": id, "revision": -1, "edits": [range.clone()]}), false),
        // open_file
        ("open_file", json!({"path": "/a.md"}), true),
        ("open_file", json!({"path": "a.md"}), true), // relative: schema-valid, rejected later by policy
        ("open_file", json!({"path": ""}), false),
        ("open_file", json!({}), false),
        ("open_file", json!({"path": null}), false),
        ("open_file", json!({"path": "/a.md", "line": 3}), false),
    ];
    assert!(cases.len() >= 40);
    for (tool, args, want) in cases {
        assert_eq!(schema_accepts(tool, &args), want, "schema: {tool} {args}");
        assert_eq!(serde_accepts(tool, &args), want, "serde: {tool} {args}");
    }
}
