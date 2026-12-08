//! Notes over HTTP (#587): who reads, who posts, and what a blind post
//! hides, through the real site router.
//!
//! Every test builds an `AppState`, which opens a NetCDF, so they carry the
//! same `#[serial_test::serial(netcdf)]` guard as the other route tests.

use axum::http::StatusCode;
use axum::Router;
use serde_json::{json, Value};

use super::access_tests::{
    activated, delete, get, new_site, post, put, radargrams, site_router, write_people, UserSet,
};
use super::app::AccessOptions;
use super::test_support::{password_hash, sign_in, write_test_nc, Response};
use crate::project::roles::{DownloadScope, Role};

const THREAD: &str = "/api/v1/notes/threads/radargram:line-01";

/// A site with `line-01` and one person per role: `admin`, `operator`,
/// a second operator `op2`, `picker`, a second picker `pick2`, `viewer`.
fn app(access: AccessOptions) -> (tempfile::TempDir, Router) {
    let dir = new_site();
    write_test_nc(&radargrams(dir.path()).join("line-01.nc"), "line-01");
    let hash = password_hash();
    let all = DownloadScope::All;
    write_people(
        dir.path(),
        &UserSet {
            users: vec![
                activated("admin", Role::Admin, all, hash),
                activated("operator", Role::Operator, all, hash),
                activated("op2", Role::Operator, all, hash),
                activated("picker", Role::Picker, all, hash),
                activated("pick2", Role::Picker, all, hash),
                activated("viewer", Role::Viewer, all, hash),
            ],
            ..UserSet::default()
        },
    );
    let router = site_router(dir.path(), access);
    (dir, router)
}

/// Sign everyone in, in the order [`app`] lists them.
async fn sessions(app: &Router) -> [String; 6] {
    [
        sign_in(app, "admin").await,
        sign_in(app, "operator").await,
        sign_in(app, "op2").await,
        sign_in(app, "picker").await,
        sign_in(app, "pick2").await,
        sign_in(app, "viewer").await,
    ]
}

async fn say(app: &Router, thread: &str, body: Value, session: &str) -> Response {
    post(app, thread, &body, Some(session)).await
}

fn texts(response: &Response) -> Vec<String> {
    response.body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] != "event")
        .map(|entry| entry["text"].as_str().unwrap_or("").to_string())
        .collect()
}

fn entry_uri(id: &Value, action: &str) -> String {
    format!("{THREAD}/entries/{id}{action}")
}

async fn set_read_role(app: &Router, role: &str, admin: &str) -> Response {
    put(
        app,
        "/api/v1/projects/glac/access",
        &json!({"notes_read_role": role}),
        Some(admin),
    )
    .await
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn by_default_operators_read_and_pickers_post_blind() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, operator, _, picker, pick2, viewer] = sessions(&app).await;

    let task = say(
        &app,
        THREAD,
        json!({"text": "Needs more gain", "kind": "task"}),
        &operator,
    )
    .await;
    assert_eq!(task.status, StatusCode::CREATED, "{}", task.text);
    assert_eq!(task.body["kind"], "task");
    assert!(task.body["revision"].is_string(), "{}", task.text);
    assert_eq!(task.body["blind"], false);

    // A picker does not see the operators' notes, but can flag something.
    let seen = get(&app, THREAD, Some(&picker)).await;
    assert_eq!(seen.status, StatusCode::OK, "{}", seen.text);
    assert!(texts(&seen).is_empty(), "{}", seen.text);
    assert_eq!(seen.body["may"]["read"], false);
    assert_eq!(seen.body["may"]["blind"], true);
    assert_eq!(seen.body["may"]["post"], false);

    let flag = say(
        &app,
        THREAD,
        json!({"text": "DEM looks off at trace 400"}),
        &picker,
    )
    .await;
    assert_eq!(flag.status, StatusCode::CREATED, "{}", flag.text);
    assert_eq!(flag.body["blind"], true);

    // The operators discuss it; the picker sees only their own post.
    let reply = say(
        &app,
        THREAD,
        json!({"text": "Is this the 2008 DEM?", "parent": flag.body["id"]}),
        &admin,
    )
    .await;
    assert_eq!(reply.status, StatusCode::CREATED, "{}", reply.text);
    assert_eq!(
        texts(&get(&app, THREAD, Some(&picker)).await),
        ["DEM looks off at trace 400"]
    );
    assert!(texts(&get(&app, THREAD, Some(&pick2)).await).is_empty());
    assert_eq!(
        texts(&get(&app, THREAD, Some(&operator)).await),
        [
            "Needs more gain",
            "DEM looks off at trace 400",
            "Is this the 2008 DEM?"
        ]
    );

    // A viewer sees nothing at all, and an anonymous reader is asked to
    // sign in.
    let refused = get(&app, THREAD, Some(&viewer)).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    assert_eq!(refused.body["error"]["code"], "notes_not_shared");
    assert_eq!(
        get(&app, THREAD, None).await.status,
        StatusCode::UNAUTHORIZED
    );
    let refused = say(&app, THREAD, json!({"text": "hi"}), &viewer).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn a_blind_post_goes_only_to_a_radargram_and_never_as_a_reply() {
    let (_dir, app) = app(AccessOptions::default());
    let [_, operator, _, picker, ..] = sessions(&app).await;
    for thread in [
        "/api/v1/notes/threads/project",
        "/api/v1/notes/threads/group:grp",
    ] {
        let refused = say(&app, thread, json!({"text": "x"}), &picker).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{thread}: {}",
            refused.text
        );
    }
    let note = say(&app, THREAD, json!({"text": "Operators' note"}), &operator).await;
    let refused = say(
        &app,
        THREAD,
        json!({"text": "A reply", "parent": note.body["id"]}),
        &picker,
    )
    .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn when_the_admin_opens_notes_to_viewers_they_read_but_never_write() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, operator, _, picker, _, viewer] = sessions(&app).await;
    say(&app, THREAD, json!({"text": "For everyone"}), &operator).await;

    let refused = set_read_role(&app, "admin", &admin).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{}", refused.text);
    let saved = set_read_role(&app, "viewer", &admin).await;
    assert_eq!(saved.status, StatusCode::OK, "{}", saved.text);
    assert_eq!(saved.body["notes_read_role"], "viewer");

    let read = get(&app, THREAD, Some(&viewer)).await;
    assert_eq!(texts(&read), ["For everyone"]);
    assert_eq!(read.body["may"]["post"], false);
    assert_eq!(read.body["may"]["blind"], false);
    let refused = say(&app, THREAD, json!({"text": "Can I?"}), &viewer).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);

    // A picker now reads and posts openly, to any thread.
    let open = say(
        &app,
        "/api/v1/notes/threads/project",
        json!({"text": "Hello"}),
        &picker,
    )
    .await;
    assert_eq!(open.status, StatusCode::CREATED, "{}", open.text);
    assert_eq!(open.body["blind"], false);
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn only_the_author_edits_and_only_the_author_or_an_admin_deletes_or_converts() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, operator, op2, ..] = sessions(&app).await;
    let note = say(&app, THREAD, json!({"text": "Typo here"}), &operator).await;
    let id = &note.body["id"];

    let refused = send_patch(&app, &entry_uri(id, ""), json!({"text": "Mine now"}), &op2).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    let refused = send_patch(
        &app,
        &entry_uri(id, ""),
        json!({"text": "Mine now"}),
        &admin,
    )
    .await;
    assert_eq!(
        refused.status,
        StatusCode::FORBIDDEN,
        "an admin does not edit another's words"
    );
    let edited = send_patch(
        &app,
        &entry_uri(id, ""),
        json!({"text": "Fixed"}),
        &operator,
    )
    .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.text);
    assert_eq!(edited.body["text"], "Fixed");
    assert!(edited.body["edited_at"].is_string());

    let refused = post(
        &app,
        &entry_uri(id, "/convert"),
        &json!({"kind": "task"}),
        Some(&op2),
    )
    .await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    let converted = post(
        &app,
        &entry_uri(id, "/convert"),
        &json!({"kind": "task"}),
        Some(&admin),
    )
    .await;
    assert_eq!(converted.status, StatusCode::OK, "{}", converted.text);
    assert_eq!(converted.body["kind"], "task");

    assert_eq!(
        delete(&app, &entry_uri(id, ""), Some(&op2)).await.status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        delete(&app, &entry_uri(id, ""), Some(&admin)).await.status,
        StatusCode::NO_CONTENT
    );
    let thread = get(&app, THREAD, Some(&operator)).await;
    let stub = &thread.body["entries"][0];
    assert_eq!(stub["deleted"]["by"], "admin");
    assert_eq!(stub["text"], "", "{stub}");
}

async fn send_patch(app: &Router, uri: &str, body: Value, session: &str) -> Response {
    use axum::body::Body;
    use axum::http::header;
    super::test_support::send(
        app,
        super::access_tests::request("PATCH", uri, Some(session))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
    )
    .await
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn any_operator_resolves_and_the_author_of_a_blind_task_may_reopen_it() {
    let (_dir, app) = app(AccessOptions::default());
    let [_, operator, op2, picker, pick2, _] = sessions(&app).await;
    let flag = say(
        &app,
        THREAD,
        json!({"text": "Increase the gain", "kind": "task"}),
        &picker,
    )
    .await;
    let id = &flag.body["id"];

    let refused = post(&app, &entry_uri(id, "/resolve"), &json!({}), Some(&picker)).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    let resolved = post(&app, &entry_uri(id, "/resolve"), &json!({}), Some(&op2)).await;
    assert_eq!(resolved.status, StatusCode::OK, "{}", resolved.text);
    assert_eq!(resolved.body["resolved"]["by"], "op2");
    let again = post(
        &app,
        &entry_uri(id, "/resolve"),
        &json!({}),
        Some(&operator),
    )
    .await;
    assert_eq!(again.status, StatusCode::CONFLICT, "{}", again.text);

    // The picker learns it was resolved, though not from the event line.
    let mine = get(&app, THREAD, Some(&picker)).await;
    assert_eq!(mine.body["entries"].as_array().unwrap().len(), 1);
    assert_eq!(mine.body["entries"][0]["resolved"]["by"], "op2");

    // Another picker may not reopen it; the author can.
    let refused = post(&app, &entry_uri(id, "/reopen"), &json!({}), Some(&pick2)).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    let reopened = post(&app, &entry_uri(id, "/reopen"), &json!({}), Some(&picker)).await;
    assert_eq!(reopened.status, StatusCode::OK, "{}", reopened.text);
    assert!(reopened.body["resolved"].is_null());

    // Both are recorded for those who read the thread.
    let thread = get(&app, THREAD, Some(&operator)).await;
    let events: Vec<_> = thread.body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] == "event")
        .map(|entry| (entry["by"].clone(), entry["event"]["type"].clone()))
        .collect();
    assert_eq!(
        events,
        [
            (json!("op2"), json!("resolved")),
            (json!("picker"), json!("reopened"))
        ]
    );
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn unread_follows_what_others_said_and_clears_when_seen() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, operator, ..] = sessions(&app).await;
    let summary = |session: String| {
        let app = app.clone();
        async move { get(&app, "/api/v1/notes/summary", Some(&session)).await }
    };

    let task = say(
        &app,
        THREAD,
        json!({"text": "Check the DEM", "kind": "task"}),
        &operator,
    )
    .await;
    let mine = summary(operator.clone()).await;
    assert_eq!(mine.body["threads"][0]["unread"], false, "{}", mine.text);
    let theirs = summary(admin.clone()).await;
    assert_eq!(theirs.body["threads"][0]["thread"], "radargram:line-01");
    assert_eq!(theirs.body["threads"][0]["unread"], true);
    assert_eq!(theirs.body["threads"][0]["open_tasks"], 1);

    let seen = put(
        &app,
        &format!("{THREAD}/seen"),
        &json!({"entry": 99}),
        Some(&admin),
    )
    .await;
    assert_eq!(seen.status, StatusCode::OK, "{}", seen.text);
    assert_eq!(seen.body["seen"], 1, "clamped to the last entry");
    assert_eq!(
        summary(admin.clone()).await.body["threads"][0]["unread"],
        false
    );

    // A resolution is an event: it changes the count, not the marker.
    post(
        &app,
        &entry_uri(&task.body["id"], "/resolve"),
        &json!({}),
        Some(&operator),
    )
    .await;
    let after = summary(admin.clone()).await;
    assert_eq!(after.body["threads"][0]["unread"], false);
    assert_eq!(after.body["threads"][0]["open_tasks"], 0);
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn recent_notes_are_newest_first_across_threads_and_filtered_by_sight() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, operator, _, picker, ..] = sessions(&app).await;
    say(
        &app,
        "/api/v1/notes/threads/project",
        json!({"text": "First"}),
        &admin,
    )
    .await;
    say(&app, THREAD, json!({"text": "Second"}), &picker).await;
    say(&app, THREAD, json!({"text": "Third"}), &operator).await;

    let recent = get(&app, "/api/v1/notes/recent?limit=2", Some(&operator)).await;
    assert_eq!(recent.status, StatusCode::OK, "{}", recent.text);
    let entries = recent.body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    // Within one second the order falls back to thread and id, so only
    // the set is certain here; all three are newer than nothing.
    let all = get(&app, "/api/v1/notes/recent", Some(&operator)).await;
    assert_eq!(all.body["entries"].as_array().unwrap().len(), 3);

    let theirs = get(&app, "/api/v1/notes/recent", Some(&picker)).await;
    let entries = theirs.body["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["entry"]["text"], "Second");
    assert_eq!(entries[0]["thread"], "radargram:line-01");
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn only_what_exists_can_be_written_about() {
    let (_dir, app) = app(AccessOptions::default());
    let [admin, ..] = sessions(&app).await;
    let missing = say(
        &app,
        "/api/v1/notes/threads/radargram:line-99",
        json!({"text": "x"}),
        &admin,
    )
    .await;
    assert_eq!(missing.status, StatusCode::NOT_FOUND, "{}", missing.text);
    let group = "/api/v1/notes/threads/group:grp";
    let empty = say(&app, group, json!({"text": "x"}), &admin).await;
    assert_eq!(empty.status, StatusCode::NOT_FOUND, "{}", empty.text);
    let bad = get(&app, "/api/v1/notes/threads/layer:bed", Some(&admin)).await;
    assert_eq!(bad.status, StatusCode::BAD_REQUEST, "{}", bad.text);

    let grouped = put(
        &app,
        "/api/v1/datasets/line-01/properties",
        &json!({"grouping": "group", "group_id": "grp"}),
        Some(&admin),
    )
    .await;
    assert!(grouped.status.is_success(), "{}", grouped.text);
    let posted = say(&app, group, json!({"text": "The whole campaign"}), &admin).await;
    assert_eq!(posted.status, StatusCode::CREATED, "{}", posted.text);
    assert!(posted.body["revision"].is_null());
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn a_read_only_server_shows_notes_but_takes_none() {
    let (dir, app) = app(AccessOptions::default());
    let [_, operator, ..] = sessions(&app).await;
    say(&app, THREAD, json!({"text": "Written before"}), &operator).await;

    let read_only = site_router(
        dir.path(),
        AccessOptions {
            read_only: true,
            ..AccessOptions::default()
        },
    );
    let operator = sign_in(&read_only, "operator").await;
    let read = get(&read_only, THREAD, Some(&operator)).await;
    assert_eq!(texts(&read), ["Written before"]);
    assert_eq!(read.body["may"]["post"], false);
    let refused = say(&read_only, THREAD, json!({"text": "x"}), &operator).await;
    assert_eq!(refused.status, StatusCode::FORBIDDEN, "{}", refused.text);
    assert_eq!(refused.body["error"]["code"], "read_only");
    // Reading is the reader's own state, so it is still kept.
    let seen = put(
        &read_only,
        &format!("{THREAD}/seen"),
        &json!({"entry": 1}),
        Some(&operator),
    )
    .await;
    assert_eq!(seen.status, StatusCode::OK, "{}", seen.text);
}

#[tokio::test]
#[serial_test::serial(netcdf)]
async fn ridal_gui_is_one_person_talking_to_themselves() {
    let dir = super::test_support::new_project();
    write_test_nc(
        &super::test_support::project_radargrams(dir.path()).join("line-01.nc"),
        "line-01",
    );
    let app = super::access_tests::gui_router(dir.path(), AccessOptions::default());
    let uri = "/api/v1/projects/default/notes/threads/radargram:line-01";
    let posted = post(
        &app,
        uri,
        &json!({"text": "Note to self", "kind": "task"}),
        None,
    )
    .await;
    assert_eq!(posted.status, StatusCode::CREATED, "{}", posted.text);
    assert_eq!(posted.body["by"], crate::identity::DEFAULT_USER);
    let resolved = post(
        &app,
        &format!("{uri}/entries/{}/resolve", posted.body["id"]),
        &json!({}),
        None,
    )
    .await;
    assert_eq!(resolved.status, StatusCode::OK, "{}", resolved.text);
    let thread = get(&app, uri, None).await;
    assert_eq!(thread.body["may"]["read"], true);
    assert_eq!(thread.body["may"]["moderate"], false);
}
