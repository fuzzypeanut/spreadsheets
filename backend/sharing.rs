use super::*;
use axum::extract::Path as RoutePath;

async fn directory(app: &App, who: &Claims, id: Uuid, operation: Value) -> Result<Value, Fault> {
    let (_, claims) = who.delegation.split_once('.').ok_or(DENIED)?;
    let (claims, _) = claims.split_once('.').ok_or(DENIED)?;
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).map_err(|_| DENIED)?)
        .map_err(|_| DENIED)?;
    let delegation_id = claims["jti"].as_str().ok_or(DENIED)?;
    let body = json!({
        "delegation":who.delegation,
        "check":{"organizationId":who.organization_id,"action":ACTION,
            "resource":{"organizationId":who.organization_id,"owner":PLUGIN,
              "type":"platform.route","id":"personal","capabilityVersion":"1.0.0"}},
        "resourceType":"workbook","resourceId":id,"operation":operation
    });
    let now = chrono::Utc::now().timestamp();
    let message = format!("{}.{}",
        URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#),
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
            "iss":app.principal,"sub":app.principal,"aud":"fp.authorization",
            "iat":now,"nbf":now,"exp":now+5,"jti":Uuid::new_v4(),
            "scope":"authorization:sharing-directory","delegation_id":delegation_id,
            "command_digest":URL_SAFE_NO_PAD.encode(Sha256::digest(serde_json::to_vec(&body).map_err(|_| INVALID)?)),
        })).map_err(|_| INVALID)?));
    let proof = format!("{}.{}", message, URL_SAFE_NO_PAD.encode(app.readiness.sign(message.as_bytes())));
    app.authorization.request(Method::POST, "/api/v1/authorization/sharing-directory", &proof, Some(&body), None)
        .await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api { status:400, .. } => INVALID,
            fuzzypeanut_sdk::Error::Api { status:401 | 403, .. } => DENIED,
            _ => UNAVAILABLE,
        })
}

fn target(entry: &Value) -> Value {
    if let Some(id) = entry["recipient"].as_str() {
        json!({"kind":"account","id":id})
    } else {
        json!({"kind":"group","id":entry["groupId"]})
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    query: String,
    cursor: Option<String>,
}

pub(super) async fn search(
    State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>, Json(search): Json<Search>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT actor FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL")
        .bind(&who.organization_id).bind(id).fetch_optional(&app.db).await?;
    if owner != Some(who.sub) { return Err(MISSING); }
    Ok(Json(directory(&app, &who, id, json!({"kind":"search","query":search.query,"cursor":search.cursor})).await?))
}


use sqlx::{PgConnection, PgExecutor};
use std::time::{Duration, Instant};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupDecision {
    matched_group_ids: Vec<String>,
    policy_revision: i64,
}

async fn match_groups(app: &App, who: &Claims, candidates: &[String]) -> Result<Vec<String>, Fault> {
    let mut result = GroupDecision::default();
    for group_ids in candidates.chunks(32) {
        let check = json!({
            "check": {"organizationId":who.organization_id, "action":ACTION,
                "resource":{"organizationId":who.organization_id,"owner":PLUGIN,
                    "type":"platform.route","id":"personal","capabilityVersion":"1.0.0"}},
            "groupIds":group_ids
        });
        let decision: GroupDecision = app.authorization.request(
            Method::POST, "/api/v1/authorization/group-membership/check", &who.delegation, Some(&check), None,
        ).await.map_err(|error| match error {
            fuzzypeanut_sdk::Error::Api {status: 401 | 403, ..} => DENIED,
            _ => UNAVAILABLE,
        })?;
        if decision.policy_revision <= 0 ||
            (result.policy_revision != 0 && result.policy_revision != decision.policy_revision) ||
            decision.matched_group_ids.iter().any(|id| !group_ids.contains(id)) {
            return Err(UNAVAILABLE);
        }
        result.policy_revision = decision.policy_revision;
        result.matched_group_ids.extend(decision.matched_group_ids);
    }
    Ok(result.matched_group_ids)
}

async fn current_groups(app: &App, who: &Claims, candidates: &[String]) -> Result<Vec<String>, Fault> {
    match match_groups(app, who, candidates).await {
        Err(Fault(StatusCode::FORBIDDEN, _, _)) => Ok(Vec::new()),
        matched => matched,
    }
}

/// The groups of a member that count for one workbook, as Authorization answered a moment ago.
pub(super) struct Groups { matched: Vec<String>, asked: Instant }

/// How long that answer counts. A request can wait for a lock after it.
const ANSWER_VALID: Duration = Duration::from_secs(10);

async fn granted(db: impl PgExecutor<'_>, who: &Claims, id: Uuid) -> Result<Vec<String>, Fault> {
    Ok(sqlx::query_scalar(
        "SELECT group_id FROM workbook_group_grant g JOIN workbook w ON
            (w.organization,w.id)=(g.organization,g.workbook_id)
         WHERE g.organization=$1 AND g.workbook_id=$2 AND w.deleted_at IS NULL AND w.actor<>$3
         ORDER BY group_id LIMIT 16",
    ).bind(&who.organization_id).bind(id).bind(who.sub).fetch_all(db).await?)
}

/// Asks Authorization for the groups of the member, before the caller opens a transaction. No connection or row lock waits
/// for the answer. The grants themselves are read again by `role`, under the caller's lock.
pub(super) async fn decide(app: &App, who: &Claims, id: Uuid) -> Result<Groups, Fault> {
    let candidates = granted(&app.db, who, id).await?;
    let asked = Instant::now();
    Ok(Groups { matched: current_groups(app, who, &candidates).await?, asked })
}

pub(super) async fn role(db: &mut PgConnection, who: &Claims, id: Uuid, groups: &Groups) -> Result<String, Fault> {
    if !groups.matched.is_empty() && groups.asked.elapsed() > ANSWER_VALID { return Err(UNAVAILABLE); }
    sqlx::query_scalar::<_, Option<String>>("SELECT workbook_role($1,$2,$3,$4)")
        .bind(&who.organization_id).bind(id).bind(who.sub).bind(&groups.matched)
        .fetch_one(&mut *db).await?.ok_or(MISSING)
}

/// For the office provider, which calls with its own transaction.
pub(super) async fn access(app: &App, db: &mut PgConnection, who: &Claims, id: Uuid) -> Result<String, Fault> {
    let candidates = granted(&mut *db, who, id).await?;
    let asked = Instant::now();
    let groups = Groups { matched: current_groups(app, who, &candidates).await?, asked };
    role(db, who, id, &groups).await
}

/// Authorization is asked for 32 groups at a time. What is shared only with a group beyond these is not in the lists, but
/// its link works. The lists of everybody must not fail because many groups are in use.
const MAX_GROUPS: i64 = 1024;

pub(super) async fn listing_groups(app: &App, who: &Claims) -> Result<Vec<String>, Fault> {
    let candidates: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT g.group_id FROM workbook_group_grant g JOIN workbook w
            ON (w.organization,w.id)=(g.organization,g.workbook_id)
         WHERE g.organization=$1 AND w.deleted_at IS NULL AND w.actor<>$2 ORDER BY g.group_id LIMIT $3",
    ).bind(&who.organization_id).bind(who.sub).bind(MAX_GROUPS).fetch_all(&app.db).await?;
    current_groups(app, who, &candidates).await
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum GrantRole { Viewer, Commenter, Editor, Revoked }

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grant {
    recipient: Option<Uuid>,
    group_id: Option<String>,
    role: GrantRole,
}

pub(super) async fn grants(db: &mut PgConnection, who: &Claims, id: Uuid) -> Result<Vec<Value>, Fault> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object('recipient', recipient,'role',role) FROM workbook_grant
         WHERE organization=$1 AND workbook_id=$2
         UNION ALL
         SELECT jsonb_build_object('groupId',group_id,'role',role) FROM workbook_group_grant
         WHERE organization=$1 AND workbook_id=$2",
    ).bind(&who.organization_id).bind(id).fetch_all(db).await?)
}

/// Adds the names from the directory. The caller has ended its transaction.
pub(super) async fn named(app: &App, who: &Claims, id: Uuid, mut entries: Vec<Value>) -> Result<Value, Fault> {
    for batch in entries.chunks_mut(25) {
        let recipients: Vec<_> = batch.iter().map(target).collect();
        let Ok(result) = directory(&app, &who, id, json!({"kind":"resolve","recipients":recipients})).await
            else { break };
        if let Some(labels) = result["items"].as_array() {
            for (entry, subject) in batch.iter_mut().zip(recipients) {
                if let Some(label) = labels.iter().find(|row| row["kind"] == subject["kind"] && row["id"] == subject["id"]) {
                    entry["displayName"] = label["displayName"].clone();
                    entry["disambiguator"] = label["disambiguator"].clone();
                }
            }
        }
    }
    Ok(json!({"entries":entries}))
}

impl Grant {
    fn role(&self) -> Option<&'static str> {
        match self.role {
            GrantRole::Viewer => Some("viewer"),
            GrantRole::Commenter => Some("commenter"),
            GrantRole::Editor => Some("editor"),
            GrantRole::Revoked => None,
        }
    }
}

/// A change of access, with the answer whether the workbook may be shared with this person or group.
pub(super) struct Change { grant: Grant, eligible: Result<(), Fault> }

/// Asks Authorization before the transaction, so that no lock waits for the answer. It counts only for the owner, whom the
/// caller checks under the lock.
pub(super) async fn prepare(app: &App, who: &Claims, id: Uuid, bytes: &[u8]) -> Result<Change, Fault> {
    let grant: Grant = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let owner: Option<Uuid> = sqlx::query_scalar("SELECT actor FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL")
        .bind(&who.organization_id).bind(id).fetch_optional(&app.db).await?;
    let eligible = if owner != Some(who.sub) { Err(DENIED) } else if grant.role().is_none() { Ok(()) } else { eligible(app, who, id, &grant).await };
    Ok(Change { grant, eligible })
}

async fn eligible(app: &App, who: &Claims, id: Uuid, grant: &Grant) -> Result<(), Fault> {
    let recipient = target(&json!({"recipient":grant.recipient,"groupId":grant.group_id}));
    let decision = directory(app, who, id, json!({"kind":"validate","recipient":recipient})).await?;
    if decision["eligible"] != true { return Err(DENIED); }
    if let Some(group) = &grant.group_id { match_groups(app, who, std::slice::from_ref(group)).await?; }
    Ok(())
}

pub(super) async fn grant(db: &mut PgConnection, who: &Claims, id: Uuid, change: Change) -> Result<&'static str, Fault> {
    let Change { grant: data, eligible } = change;
    eligible?;
    let role = data.role();
    let tenant = &who.organization_id;
    let (changed, action) = match (data.recipient, data.group_id) {
        (Some(recipient), None) if recipient != who.sub && !recipient.is_nil() => {
            if let Some(role) = role {
                let changed = sqlx::query(
                    "INSERT INTO workbook_grant (organization,workbook_id,recipient,role)
                     SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM workbook_grant
                          WHERE organization=$1 AND workbook_id=$2)<100 OR EXISTS(
                          SELECT 1 FROM workbook_grant WHERE organization=$1 AND workbook_id=$2 AND recipient=$3)
                     ON CONFLICT (organization,workbook_id,recipient) DO UPDATE SET role=excluded.role",
                ).bind(tenant).bind(id).bind(recipient).bind(role).execute(&mut *db).await?;
                (changed.rows_affected()>0, "share")
            } else {
                sqlx::query("DELETE FROM workbook_grant WHERE organization=$1 AND workbook_id=$2 AND recipient=$3")
                    .bind(tenant).bind(id).bind(recipient).execute(&mut *db).await?;
                (true, "revoke")
            }
        }
        (None, Some(group)) if !group.is_empty() && group.len()<=128 &&
            group.trim()==group && !group.chars().any(char::is_control) => {
            if let Some(role) = role {
                let changed = sqlx::query(
                    "INSERT INTO workbook_group_grant (organization,workbook_id,group_id,role)
                     SELECT $1,$2,$3,$4 WHERE (SELECT count(*) FROM workbook_group_grant
                         WHERE organization=$1 AND workbook_id=$2)<16 OR EXISTS(
                         SELECT 1 FROM workbook_group_grant WHERE organization=$1 AND workbook_id=$2 AND group_id=$3)
                     ON CONFLICT (organization,workbook_id,group_id) DO UPDATE SET role=excluded.role",
                ).bind(tenant).bind(id).bind(group).bind(role).execute(&mut *db).await?;
                (changed.rows_affected()>0, "share-group")
            } else {
                sqlx::query("DELETE FROM workbook_group_grant WHERE organization=$1 AND workbook_id=$2 AND group_id=$3")
                    .bind(tenant).bind(id).bind(group).execute(&mut *db).await?;
                (true, "revoke-group")
            }
        }
        _ => return Err(INVALID),
    };
    if !changed { return Err(Fault(StatusCode::CONFLICT, "SHARING_LIMIT", "This workbook has reached its sharing limit.")); }
    sqlx::query("DELETE FROM workbook_presence WHERE organization=$1 AND workbook_id=$2")
        .bind(tenant).bind(id).execute(db).await?;
    Ok(action)
}
