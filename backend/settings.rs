//! Settings v1. Store only declared choices. Replay and changes share the same row lock.
use super::*;
use axum::extract::{Path as RoutePath, RawQuery};
use fuzzypeanut_sdk::{AuthorizationCheck, Decision, SettingsPermission, SettingsPermissionCheck};
use std::collections::BTreeMap;
type Choices = BTreeMap<String, Value>;
type Reply = Result<Response, Fault>;
const PREFIX: &str = "org.fuzzypeanut.spreadsheets.";
const MEMBER_STORAGE: &str = "org.fuzzypeanut.spreadsheets.member-storage";

/// What the workbooks of one member may take as PostgreSQL stores them, in bytes. The setting counts GiB.
pub(super) async fn member_storage(db: &mut sqlx::PgConnection) -> Result<i64, Fault> {
    let (_, server) = read(db, "", "").await?;
    Ok(server.get(MEMBER_STORAGE).and_then(Value::as_i64).unwrap_or(10) << 30)
}

fn valid(key: &str, value: &Value) -> bool {
    match key {
        "theme" => matches!(value.as_str(), Some("system" | "light" | "dark")),
        "member-storage" => value.as_i64().is_some_and(|size| (1..=10_000).contains(&size)),
        _ => false,
    }
}

fn known(key: &str) -> bool {
    matches!(key, "theme")
}

fn response(value: Value) -> Response {
    ([(header::CACHE_CONTROL, "no-store")], Json(value)).into_response()
}

fn conflict(code: &str) -> Response {
    (StatusCode::CONFLICT, Json(json!({"code":code}))).into_response()
}

async fn authorize(
    app: &App,
    headers: &HeaderMap,
    level: &str,
    subject: Option<Uuid>,
) -> Result<Claims, Fault> {
    let permission = match level {
        "personal" | "effective" => return actor(app, headers).await,
        "diagnosis" => SettingsPermission::Diagnose,
        "server" => SettingsPermission::Server,
        _ => return Err(INVALID),
    };
    let who = unverified_claims(app, headers)?;
    if who.device_protocol.is_some() || who.device_books.is_some() || who.organization_id.is_empty() {
        return Err(UNAUTHORIZED);
    }
    let resource = ResourceReference {
        organization_id: who.organization_id.clone(),
        owner: PLUGIN.into(),
        resource_type: "platform.route".into(),
        id: "personal".into(),
        capability_version: "1.0.0".into(),
    };
    let check = AuthorizationCheck {
        organization_id: who.organization_id.clone(),
        action: ACTION.into(),
        resource,
    };
    let request = SettingsPermissionCheck {
        check,
        permission,
        member_id: subject.map(|id| id.to_string()),
    };
    match app
        .authorization
        .check_settings_permission(&request, &who.delegation)
        .await
    {
        Ok(result) if result.decision == Decision::Allow => Ok(who),
        Ok(_)
        | Err(fuzzypeanut_sdk::Error::Api {
            status: 400..=499, ..
        }) => Err(DENIED),
        Err(_) => Err(UNAVAILABLE),
    }
}

fn scope(who: &Claims, level: &str) -> (String, String) {
    let org = if level == "server" {
        String::new()
    } else {
        who.organization_id.clone()
    };
    let member = if level == "personal" {
        who.sub.to_string()
    } else {
        String::new()
    };
    (org, member)
}

async fn read(db: &mut sqlx::PgConnection, org: &str, member: &str) -> Result<(i64, Choices), Fault> {
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT revision,choices::text FROM editor_settings WHERE organization=$1 AND member=$2",
    )
    .bind(org)
    .bind(member)
    .fetch_optional(db)
    .await?;
    match row {
        Some((revision, text)) => Ok((revision, serde_json::from_str(&text).map_err(|_| UNAVAILABLE)?)),
        None => Ok((0, Choices::new())),
    }
}

async fn record(
    db: &mut sqlx::PgConnection,
    who: &Claims,
    level: &str,
    subject: Option<Uuid>,
) -> Result<(), Fault> {
    sqlx::query(
        "INSERT INTO editor_setting_audit (id,organization,actor,subject,operation) VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(Uuid::new_v4())
    .bind(&who.organization_id)
    .bind(who.sub)
    .bind(subject)
    .bind(level)
    .execute(db)
    .await?;
    Ok(())
}

async fn resolve(db: &mut sqlx::PgConnection, org: &str, subject: Uuid) -> Result<Value, Fault> {
    let (_, personal) = read(db, org, &subject.to_string()).await?;
    let mut result = json!({});
    for name in ["theme"] {
        let key = format!("{PREFIX}{name}");
        result[&key] = personal
            .get(&key)
            .map_or(Value::Null, |value| json!({"source":"personal","value":value}));
    }
    let (_, server) = read(db, "", "").await?;
    result[MEMBER_STORAGE] = server.get(MEMBER_STORAGE)
        .map_or(Value::Null, |value| json!({"source":"server","value":value}));
    Ok(result)
}

pub async fn get(
    State(app): State<Arc<App>>,
    RoutePath(level): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    method: Method,
    body: Bytes,
) -> Reply {
    if method != Method::GET || query.is_some() || !body.is_empty() || level == "diagnosis" {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, &level, None).await?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    let result = if level == "effective" {
        json!({"values": resolve(&mut tx, &who.organization_id, who.sub).await?})
    } else {
        let (org, member) = scope(&who, &level);
        let (revision, values) = read(&mut tx, &org, &member).await?;
        let snapshot = json!({"revision":revision, "values":values});

        snapshot
    };
    tx.commit().await?;
    if matches!(level.as_str(), "organization" | "server") {
        authorize(&app, &headers, &level, None).await?;
    }
    Ok(response(result))
}

pub async fn diagnose(
    State(app): State<Arc<App>>,
    RoutePath(raw): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    method: Method,
    body: Bytes,
) -> Reply {
    let member = Uuid::parse_str(&raw).map_err(|_| INVALID)?;
    if member.to_string() != raw || query.is_some() || method != Method::GET || !body.is_empty() {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, "diagnosis", Some(member)).await?;
    let mut tx = app.db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await?;
    let result = resolve(&mut tx, &who.organization_id, member).await?;
    authorize(&app, &headers, "diagnosis", Some(member)).await?;
    record(&mut tx, &who, "diagnosis", Some(member)).await?;
    tx.commit().await?;
    Ok(response(json!({"values": result})))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Write {
    revision: i64,
    request_id: String,
    #[serde(deserialize_with = "unique")]
    values: Choices,
}

fn unique<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Choices, D::Error> {
    struct Unique;
    impl<'de> serde::de::Visitor<'de> for Unique {
        type Value = Choices;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("unique settings")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Choices, A::Error> {
            let mut values = Choices::new();
            while let Some((key, value)) = map.next_entry()? {
                if values.insert(key, value).is_some() {
                    return Err(serde::de::Error::custom("duplicate setting"));
                }
            }
            Ok(values)
        }
    }
    d.deserialize_map(Unique)
}

pub async fn put(
    State(app): State<Arc<App>>,
    RoutePath(level): RoutePath<String>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Reply {
    if query.is_some()
        || body.len() > 16_384
        || matches!(level.as_str(), "diagnosis" | "effective")
        || headers.contains_key("x-fp-include-inherited")
        || !headers
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|s| s.split(';').next() == Some("application/json"))
    {
        return Err(INVALID);
    }
    let who = authorize(&app, &headers, &level, None).await?;
    let input: Write = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let id = Uuid::parse_str(&input.request_id).map_err(|_| INVALID)?;
    if id.to_string() != input.request_id
        || input.values.is_empty()
        || !(0..=9_007_199_254_740_991).contains(&input.revision)
    {
        return Err(INVALID);
    }
    let (org, member) = scope(&who, &level);
    let mut tx = app.db.begin().await?;

    sqlx::query("INSERT INTO editor_settings (organization,member) VALUES ($1,$2) ON CONFLICT DO NOTHING")
        .bind(&org)
        .bind(&member)
        .execute(&mut *tx)
        .await?;
    sqlx::query("SELECT revision FROM editor_settings WHERE organization=$1 AND member=$2 FOR UPDATE")
        .bind(&org)
        .bind(&member)
        .fetch_one(&mut *tx)
        .await?;
    authorize(&app, &headers, &level, None).await?;
    let payload = serde_json::to_string(&input).map_err(|_| INVALID)?;
    let replay: Option<(bool, String)> = sqlx::query_as(
        "SELECT payload=$5::text::jsonb,response::text FROM editor_setting_receipt
         WHERE organization=$1 AND member=$2 AND actor=$3 AND request_id=$4",
    )
    .bind(&org)
    .bind(&member)
    .bind(who.sub)
    .bind(id)
    .bind(&payload)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((same, saved)) = replay {
        if !same {
            return Ok(conflict("REQUEST_ID_REUSED"));
        }
        return Ok(response(serde_json::from_str(&saved).map_err(|_| UNAVAILABLE)?));
    }
    let (revision, mut values) = read(&mut tx, &org, &member).await?;
    if revision != input.revision {
        return Ok(conflict("STALE_REVISION"));
    }
    for (key, value) in input.values {
        let name = key.strip_prefix(PREFIX).ok_or(INVALID)?;
        let storage = key == MEMBER_STORAGE;
        if level != if storage { "server" } else { "personal" } || !(storage || known(name)) {
            return Err(INVALID);
        }
        if value.is_null() {
            values.remove(&key);
        } else if valid(name, &value) {
            values.insert(key, value);
        } else {
            return Err(INVALID);
        }
    }
    let next: i64 = sqlx::query_scalar(
        "UPDATE editor_settings SET revision=revision+1, choices=$3::text::jsonb WHERE organization=$1 AND member=$2 RETURNING revision")
        .bind(&org).bind(&member).bind(json!(values).to_string()).fetch_one(&mut *tx).await?;
    let result = json!({"revision":next,"values":values});
    sqlx::query("INSERT INTO editor_setting_receipt VALUES ($1,$2,$3,$4,$5::text::jsonb,$6::text::jsonb)")
        .bind(&org)
        .bind(&member)
        .bind(who.sub)
        .bind(id)
        .bind(payload)
        .bind(result.to_string())
        .execute(&mut *tx)
        .await?;
    record(&mut tx, &who, &level, None).await?;
    tx.commit().await?;
    Ok(response(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_declared_choices_and_unique_keys() {
        for choice in ["system", "light", "dark"] {
            assert!(valid("theme", &json!(choice)));
        }
        assert!(!valid("theme", &json!("purple")));
        assert!(!valid("theme", &json!({})));
        assert!(valid("member-storage", &json!(1)) && valid("member-storage", &json!(10_000)));
        for size in [json!(0), json!(10_001), json!(1.5), json!("10")] {
            assert!(!valid("member-storage", &size));
        }
        assert!(!known("member-storage") && !known("unknown"));
        assert!(
            serde_json::from_str::<Write>(r#"{"requestId":"a","revision":1,"values":{"k":false,"k":true}}"#)
                .is_err()
        );
    }
}
