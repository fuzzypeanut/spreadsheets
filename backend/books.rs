use super::*;
use book::{Book, LARGE};
use edits::Stored;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Selection {
    id: Option<Uuid>,
    version: Option<i64>,
    before: Option<i64>,
    history: bool,
    search: String,
    sort: Sort,
    view: View,
    sheet: Option<String>,
    offset: Option<usize>,
    since: Option<i64>,
    after: Option<Uuid>,
    operation: Option<Operation>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Sort { #[default] Modified, Name }

#[derive(Default, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum View { #[default] Personal, Shared, Recent, Starred, #[serde(skip)] Accessible }

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Operation { Rename, Duplicate, Validate, Sharing, Star, Restore, Edit, Comment, Chunk, Sync, DraftKey, Import }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write<'a> { title: String, #[serde(borrow)] content: &'a RawValue }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rename { title: String }

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid, title: String, revision: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    role: String,
    starred: bool,
    preview: Value,
}

pub(super) fn unique_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

pub(super) async fn workbooks(
    State(app): State<Arc<App>>, method: Method, headers: HeaderMap,
    selected: Result<Query<Selection>, axum::extract::rejection::QueryRejection>, bytes: Bytes,
) -> Result<Response, Fault> {
    let who = actor(&app, &headers).await?;
    let Query(selected) = selected.map_err(|_| INVALID)?;
    if matches!(selected.operation,Some(Operation::Import)) {
        let id=selected.id.filter(|id|!id.is_nil()).ok_or(INVALID)?;
        return imports::upload(&app,&who,id,method,selected.offset,&bytes).await;
    }
    if matches!(selected.operation,Some(Operation::DraftKey)) {
        if method!=Method::GET { return Err(INVALID); }
        let id=selected.id.ok_or(INVALID)?;
        let groups=sharing::decide(&app,&who,id).await?;
        let mut db=app.db.acquire().await?;
        if !matches!(sharing::role(&mut db,&who,id,&groups).await?.as_str(),"owner"|"editor") { return Err(DENIED); }
        let master = &app.draft_key;
        let scope=serde_json::to_vec(&("spreadsheets-draft-v1",&who.organization_id,who.sub,id)).map_err(|_|INVALID)?;
        let key=ring::hmac::sign(master,&scope);
        return Ok(Json(json!({"key":URL_SAFE_NO_PAD.encode(key.as_ref())})).into_response());
    }
    if matches!(selected.operation,Some(Operation::Sync)) {
        let id=selected.id.ok_or(INVALID)?;
        let position=match method {
            Method::GET if bytes.is_empty()=>None,
            Method::POST=>Some(bytes.as_ref()),
            _=>return Err(INVALID),
        };
        return live::sync(&app,&who,id,selected.since,position).await;
    }
    if method == Method::GET {
        return read(&app, &who, selected).await;
    }

    if method == Method::POST && selected.id.is_none() && matches!(selected.operation,Some(Operation::Validate)) {
        let _room = reading::room(&who,bytes.len()).await?;
        let data: Write = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        Book::accept(data.content.get().as_bytes())?;
        return Ok(Json(json!({"valid":true})).into_response());
    }

    let requires_revision = !matches!(selected.operation, Some(Operation::Sharing | Operation::Star | Operation::Comment));
    let expected = if selected.id.is_some() && requires_revision {
        Some(unique_header(&headers, "if-match").and_then(|x| x.strip_prefix('"')?.strip_suffix('"')?.parse::<i64>().ok())
            .filter(|x| *x > 0).ok_or(REVISION)?)
    } else { None };
    let action = match (&method, selected.id, selected.operation) {
        (&Method::POST, None, None) => "create",
        (&Method::POST, Some(_), Some(Operation::Duplicate)) => "duplicate",
        (&Method::PUT, Some(_), Some(Operation::Rename)) => "rename",
        (&Method::PUT, Some(_), None) => "save",
        (&Method::PUT, Some(_), Some(Operation::Edit)) => "edit",
        (&Method::POST, Some(_), Some(Operation::Comment)) => "comment",
        (&Method::PUT, Some(_), Some(Operation::Restore)) => "restore",
        (&Method::PUT, Some(_), Some(Operation::Sharing)) => "sharing",
        (&Method::PUT, Some(_), Some(Operation::Star)) => "star",
        (&Method::DELETE, Some(_), Some(Operation::Star)) => "unstar",
        (&Method::DELETE, Some(_), None) => "delete",
        _ => return Err(INVALID),
    };
    if selected.version.is_some() && action != "restore" { return Err(INVALID); }
    if matches!(action, "delete" | "duplicate" | "restore" | "star" | "unstar") && !bytes.is_empty() { return Err(INVALID); }
    if matches!(action, "rename" | "sharing") && bytes.len()>16*1024 { return Err(INVALID); }
    if action == "edit" && bytes.len()>edits::MAX_DELTA { return Err(edits::LIMIT); }
    // Authorization is asked before memory, a connection or a lock is taken.
    let groups = match selected.id { Some(id) => Some(sharing::decide(&app,&who,id).await?), None => None };
    let mut sharing = match selected.id {
        Some(id) if action == "sharing" => Some(sharing::prepare(&app,&who,id,&bytes).await?),
        _ => None,
    };
    // Only a workbook that is stored already can take more work than the limit. Its replacement is compared with it.
    let dense = action == "save" && selected.id.is_some() && book::Length::of(&bytes).work()>book::MAX_WORK;
    let loads = dense || matches!(action,"edit" | "rename" | "duplicate") || (action == "comment" && comments::adds(&bytes));
    let room = match selected.id {
        _ if !dense && matches!(action,"create" | "save") => Some(reading::room(&who,bytes.len()).await?),
        Some(id) if action == "restore" => {
            Some(reading::reserve(&app,&who,id,Some(selected.version.filter(|revision| *revision>0).ok_or(INVALID)?),0).await?)
        }
        Some(id) if loads => Some(reading::reserve(&app,&who,id,None,bytes.len()).await?),
        _ => None,
    };
    // PostgreSQL reads what these replace as well, to copy it into the history.
    let replaced = match selected.id {
        Some(id) if matches!(action,"save" | "restore") => reading::size(&mut *app.db.acquire().await?,&who,id,None).await?,
        _ => 0,
    };
    let _turn = match &room { Some(room) => room.turn(replaced).await?, None => None };
    let request = unique_header(&headers, "idempotency-key").and_then(|x| Uuid::parse_str(x).ok()).ok_or(INVALID)?;
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&json!([action, selected.id, selected.version, expected])).map_err(|_| INVALID)?);
    digest.update(&bytes);
    let digest = digest.finalize().to_vec();
    let mut tx = app.db.begin().await?;
    let org = &who.organization_id;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("{org}/{}:{request}",who.sub)).execute(&mut *tx).await?;
    let mut resource_role = None;
    let current = if let Some(id)=selected.id {
        // The content is read below, once the request is neither a replay nor out of date.
        let row: (Uuid,i64,String,bool,i64) = sqlx::query_as(
            "SELECT actor,revision,title,deleted_at IS NOT NULL,checkpoint_revision FROM workbook WHERE organization=$1 AND id=$2 FOR UPDATE")
            .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = if row.3 {
            if action != "delete" || row.0 != who.sub { return Err(MISSING); }
            "owner".to_owned()
        } else {
            sharing::role(&mut tx,&who,id,groups.as_ref().ok_or(UNAVAILABLE)?).await?
        };
        let allowed = match action {
            "star" | "unstar" => true,
            "comment" => role != "viewer",
            "save" | "edit" => matches!(role.as_str(), "owner" | "editor"),
            _ => role == "owner",
        };
        if !allowed { return Err(DENIED); }
        resource_role = Some(role);
        Some(row)
    } else { None };

    if let Some((old, response)) = sqlx::query_as::<_, (Vec<u8>,Value)>(
        "SELECT request_hash,response FROM workbook_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(org).bind(who.sub).bind(request).fetch_optional(&mut *tx).await? {
        // Existing Increment 1 request keys did not include the optional source version.
        let same = if selected.version.is_none() && old != digest {
            let mut legacy = Sha256::new();
            legacy.update(serde_json::to_vec(&json!([action, selected.id, expected])).map_err(|_| INVALID)?);
            legacy.update(&bytes);
            old.as_slice() == legacy.finalize().as_slice()
        } else { old == digest };
        if !same { return Err(REPLAY); }
        return Ok(reply(action, response));
    }

    if let Some((_, revision, _, deleted, _)) = current.as_ref() {
        if *deleted { return Err(MISSING); }
        if requires_revision && expected != Some(*revision) { return Err(STALE); }
    }
    let stored = match selected.id {
        Some(id) if loads => {
            room.as_ref().ok_or(UNAVAILABLE)?.fits(&mut tx,&who,id,None,bytes.len()).await?;
            Some(present(&mut tx,org,id).await?)
        }
        _ => None,
    };
    if let Some(id) = selected.id {
        if matches!(action, "sharing" | "star" | "unstar" | "comment") {
            let (logged, response) = if action == "sharing" {
                (sharing::grant(&mut tx,&who,id,sharing.take().ok_or(INVALID)?).await?, json!({"saved":true}))
            } else if action=="comment" {
                let book=stored.as_ref().map(Stored::book).transpose()?;
                comments::change(&mut tx,&who,id,resource_role.as_deref().ok_or(MISSING)?,book.as_ref(),&bytes).await?
            } else {
                let sql = if action == "star" {
                    "INSERT INTO workbook_star (organization,workbook_id,actor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING"
                } else {
                    "DELETE FROM workbook_star WHERE organization=$1 AND workbook_id=$2 AND actor=$3"
                };
                sqlx::query(sql).bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
                (action,json!({"starred":action=="star"}))
            };
            record(&mut tx, &who,request,id,&digest,logged,&response).await?;
            tx.commit().await?;
            return Ok(reply(action,response));
        }
    }
    let owner = current.as_ref().map_or(who.sub, |r|r.0);
    let id = if action == "duplicate" { Uuid::new_v4() } else { selected.id.unwrap_or_else(Uuid::new_v4) };
    let revision = if matches!(action,"create" | "duplicate") { 1 } else { expected.ok_or(INVALID)? + 1 };
    if action == "edit" {
        let base = current.ok_or(MISSING)?.4;
        let stored = stored.ok_or(MISSING)?;
        let mut book = stored.book()?;
        let (delta,written) = edits::accept(&bytes)?;
        let (replaced,large) = book.edit(delta)?;
        let name = title(book.title.as_deref())?.to_owned();
        let preview = book.preview();
        // Stored numbers are written out already, those of this edit are not.
        book.fits(written.saturating_sub(bytes.len()),|| Ok(stored.book()?.length()?.work()))?;
        let due = revision-base>=edits::CHECKPOINT_INTERVAL || stored.pending()+written>=edits::CHECKPOINT_BYTES;
        let content = if due { Some(book.text()?) } else { None };
        drop(book);
        drop(stored);

        let kept = keep_copy(&mut tx,&who,id,replaced,large).await?;
        let size: i32 = sqlx::query_scalar("INSERT INTO workbook_edit(organization,workbook_id,revision,actor,delta)
            VALUES ($1,$2,$3,$4,$5::text::jsonb) RETURNING delta_bytes")
            .bind(org).bind(id).bind(revision).bind(who.sub).bind(std::str::from_utf8(&bytes).map_err(|_| INVALID)?)
            .fetch_one(&mut *tx).await?;
        if size as usize>edits::MAX_DELTA*4 { return Err(edits::LIMIT); }
        sqlx::query("UPDATE workbook SET title=$4,revision=$5,preview=$6,updated_at=now(),unkept=array_append(array_remove(unkept,$7),$7),
            replaced=CASE WHEN $8 THEN 0 ELSE least(replaced+$9,1000000) END WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(org).bind(owner).bind(id).bind(name).bind(revision).bind(preview).bind(who.sub).bind(kept).bind(replaced as i32).execute(&mut *tx).await?;
        if let Some(content) = content {
            checkpoint(&mut tx,&who,id,content).await?;
            edits::compact(&mut tx,org,id,base,revision).await?;
        }
    } else if action == "delete" {
        sqlx::query("UPDATE workbook SET deleted_at=now(),revision=$4 WHERE organization=$1 AND actor=$2 AND id=$3")
            .bind(org).bind(owner).bind(id).bind(revision).execute(&mut *tx).await?;
        sqlx::query("DELETE FROM workbook_content WHERE organization=$1 AND workbook_id=$2").bind(org).bind(id).execute(&mut *tx).await?;
    } else {
        let before = current.as_ref().map(|row| (row.4,row.1));
        let restored = if action == "restore" {
            let version = selected.version.ok_or(INVALID)?;
            room.as_ref().ok_or(UNAVAILABLE)?.fits(&mut tx,&who,id,Some(version),0).await?;
            Some(at_revision(&mut tx,org,owner,id,version).await?)
        } else { stored };
        let (name, mut book) = match action {
            "rename" => {
                let renamed: Rename = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                (renamed.title, restored.as_ref().ok_or(MISSING)?.book()?)
            }
            "restore" => {
                let book = restored.as_ref().ok_or(MISSING)?.book()?;
                (book.title.clone().ok_or(INVALID)?,book)
            }
            "duplicate" => {
                let title = current.ok_or(MISSING)?.2;
                (format!("Copy of {}",title.chars().take(245).collect::<String>()), restored.as_ref().ok_or(MISSING)?.book()?)
            }
            _ => {
                let data: Write = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                let work = match &restored { Some(stored) => stored.book()?.length()?.work(), None => 0 };
                (data.title,Book::accept_up_to(data.content.get().as_bytes(),work)?)
            }
        };
        // A new workbook, or an earlier version in the place of a smaller one.
        if matches!(action,"restore" | "duplicate") && book.length()?.work()>book::MAX_WORK { return Err(DENSE); }
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 256 || name.chars().any(char::is_control) { return Err(INVALID); }
        book.title = Some(name.to_owned());
        let (content, preview) = (book.text()?,book.preview());
        drop(book);
        drop(restored);
        if revision == 1 {
            insert_workbook(&mut tx,&who,id,name,content,&preview).await?;
        } else {
            let (from, through) = before.ok_or(MISSING)?;
            keep_copy(&mut tx,&who,id,0,action != "rename").await?;
            if through>from { edits::compact(&mut tx,org,id,from,through).await?; }
            sqlx::query("UPDATE workbook SET title=$4,revision=$5,preview=$6,updated_at=now() WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(org).bind(owner).bind(id).bind(name).bind(revision).bind(preview).execute(&mut *tx).await?;
            checkpoint(&mut tx,&who,id,content).await?;
        }
    }
    let response = json!({"id":id,"revision":revision});
    record(&mut tx,&who,request,id,&digest,action,&response).await?;
    tx.commit().await?;
    Ok(reply(action,response))
}

/// A new workbook of this member.
pub(super) async fn insert_workbook(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, title: &str, content: String,
    preview: &Value) -> Result<(),Fault>
{
    has_room(db,who).await?;
    let size: i32 = sqlx::query_scalar("INSERT INTO workbook (organization,actor,id,title,content,revision,preview,checkpoint_at,unkept)
        VALUES ($1,$2,$3,$4,$5::text::jsonb,1,$6,now(),ARRAY[$2]) RETURNING content_bytes")
        .bind(&who.organization_id).bind(who.sub).bind(id).bind(title).bind(content).bind(preview).fetch_one(&mut *db).await?;
    if size>reading::MAX_STORED { Err(LIMIT) } else { Ok(()) }
}

/// Makes the newest revision the checkpoint of the workbook, with its whole content. `keep_copy` runs before.
async fn checkpoint(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, content: String) -> Result<(),Fault> {
    let size: i32 = sqlx::query_scalar("UPDATE workbook w SET content=$3::text::jsonb,checkpoint_revision=revision,checkpoint_at=now(),checkpoint_by=$4,
        unkept=CASE WHEN EXISTS (SELECT FROM workbook_revision r WHERE (r.organization,r.actor,r.workbook_id,r.revision)=
                (w.organization,w.actor,w.id,w.checkpoint_revision)) THEN ARRAY[$4] ELSE array_append(array_remove(unkept,$4),$4) END,
        replaced=CASE WHEN EXISTS (SELECT FROM workbook_revision r WHERE (r.organization,r.actor,r.workbook_id,r.revision)=
                (w.organization,w.actor,w.id,w.checkpoint_revision)) THEN 0 ELSE replaced END
        WHERE organization=$1 AND id=$2 RETURNING content_bytes")
        .bind(&who.organization_id).bind(id).bind(content).bind(who.sub).fetch_one(db).await?;
    if size>reading::MAX_STORED { Err(LIMIT) } else { Ok(()) }
}

/// The seconds between two copies in the history. They grow with it, so that it reaches far back.
const fn copy_interval(history: i64) -> f64 {
    match history {
        ..0x400_0000 => 300.0,
        ..0x1000_0000 => 3600.0,
        _ => 86_400.0,
    }
}

/// Keeps the state that the next statement replaces in the history: before a LARGE change, when it has work of other members,
/// or when it is time for a copy. The work of others comes before the interval, because later edits of the same member push out
/// what is kept for that. The copy is the last checkpoint, and the edits after it stay with it. The caller holds the row lock.
/// Returns whether the history has the state. REPLACED is what `Book::apply` counted.
async fn keep_copy(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, replaced: usize, large: bool) -> Result<bool,Fault> {
    let (others, much, history, age): (bool,bool,i64,Option<f64>) = sqlx::query_as(
        "SELECT array_remove(unkept,$3) <> '{}',replaced+$4>=$5,history_bytes[1],
             (SELECT extract(epoch FROM clock_timestamp()-changed_at)::float8 FROM workbook_revision r
              WHERE (r.organization,r.actor,r.workbook_id)=(w.organization,w.actor,w.id) ORDER BY revision DESC LIMIT 1)
         FROM workbook w WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(id).bind(who.sub).bind(replaced as i32).bind(LARGE as i32).fetch_one(&mut *db).await?;
    if large && keep_workbook(db,who,id,3).await? { return Ok(true); }
    let older = |seconds: f64| age.is_none_or(|age| age >= seconds);
    if others && (large || much || older(60.0)) { return keep_workbook(db,who,id,2).await; }
    if older(copy_interval(history)) { return keep_workbook(db,who,id,1).await; }
    Ok(false)
}

async fn keep_workbook(db: &mut sqlx::PgConnection, who: &Claims, id: Uuid, reason: i16) -> Result<bool,Fault> {
    Ok(sqlx::query_scalar("SELECT keep_workbook($1,$2,$3)").bind(&who.organization_id).bind(id).bind(reason).fetch_one(db).await?)
}

/// Whether the member may store another workbook. Only their own workbooks count, without copies. Deleted ones do, because
/// their content stays.
async fn has_room(db: &mut sqlx::PgConnection, who: &Claims) -> Result<(),Fault> {
    let limit = settings::member_storage(&mut *db).await?;
    let stored: i64 = sqlx::query_scalar("SELECT coalesce(sum(pg_column_size(content)),0)::bigint FROM workbook WHERE organization=$1 AND actor=$2")
        .bind(&who.organization_id).bind(who.sub).fetch_one(db).await?;
    if stored < limit { Ok(()) } else { Err(FULL) }
}

pub(super) fn title(value: Option<&str>) -> Result<&str,Fault> {
    value.filter(|name| !name.is_empty() && name.trim()==*name &&
        name.chars().count()<=256 && !name.chars().any(char::is_control)).ok_or(INVALID)
}

/// The workbook as it is now. The caller has reserved the memory.
pub(super) async fn present(db: &mut sqlx::PgConnection, tenant: &str, id: Uuid) -> Result<Stored,Fault> {
    let (snapshot,revision,checkpoint): (String,i64,i64) = sqlx::query_as(
        "SELECT content::text,revision,checkpoint_revision FROM workbook WHERE organization=$1 AND id=$2")
        .bind(tenant).bind(id).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    Stored::load(db,tenant,id,checkpoint,revision,snapshot).await
}

async fn at_revision(db: &mut sqlx::PgConnection, tenant: &str, owner: Uuid, id: Uuid, revision: i64)
    -> Result<Stored,Fault>
{
    let (base,content): (i64,String) = sqlx::query_as("SELECT revision,content::text FROM workbook_snapshot
        WHERE organization=$1 AND actor=$2 AND workbook_id=$3 AND revision<=$4 ORDER BY revision DESC LIMIT 1")
        .bind(tenant).bind(owner).bind(id).bind(revision).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    if base != revision {
        // The history does not keep every revision.
        if revision-base > edits::CHECKPOINT_INTERVAL { return Err(MISSING); }
        let complete: bool = sqlx::query_scalar("SELECT count(*)=$4-$3 FROM workbook_edit_range($1,$2,$3,$4)")
            .bind(tenant).bind(id).bind(base).bind(revision).fetch_one(&mut *db).await?;
        if !complete { return Err(MISSING); }
    }
    Stored::load(db,tenant,id,base,revision,content).await
}

pub(super) async fn record(tx: &mut sqlx::PgConnection, who: &Claims, request: Uuid, id: Uuid, digest: &[u8],
    action: &str, response: &Value) -> Result<(), Fault>
{
    sqlx::query("INSERT INTO workbook_mutation (organization,actor,request_id,workbook_id,request_hash,action,response,audit_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(&who.organization_id).bind(who.sub).bind(request).bind(id).bind(digest).bind(action).bind(response)
        .bind(Uuid::new_v4()).execute(tx).await?;
    Ok(())
}

fn reply(action: &str, body: Value) -> Response {
    let status = if matches!(action,"create" | "duplicate") { StatusCode::CREATED } else { StatusCode::OK };
    (status, Json(body)).into_response()
}

async fn read(app: &App, who: &Claims, query: Selection) -> Result<Response,Fault> {
    if let Some(id) = query.id {
        // The parts after the first one are normally kept for this member.
        let kept = matches!(query.operation,Some(Operation::Chunk)) && query.version.is_some() && query.offset.is_some_and(|offset| offset>0);
        if kept || query.history || matches!(query.operation,Some(Operation::Sharing | Operation::Comment)) {
            if let Some(answer) = parts(app,who,id,&query).await? { return Ok(answer); }
        }
        return content(app,who,id,query).await;
    }
    let mut items = listing(app,who,query,26).await?;
    let next = (items.len()>25).then(|| items[24].id);
    items.truncate(25);
    Ok(Json(json!({"items":items,"nextCursor":next})).into_response())
}

/// What can be read without loading the workbook. Nothing when the requested part is no longer kept.
async fn parts(app: &App, who: &Claims, id: Uuid, query: &Selection) -> Result<Option<Response>,Fault> {
    let org = &who.organization_id;
    let groups = sharing::decide(app,who,id).await?;
    let memory = json::ANSWERS.reserve(Some(who.sub),ANSWER).await?;
    let mut tx = app.db.begin().await?;
    let (owner, title, revision): (Uuid,String,i64) = sqlx::query_as(
        "SELECT actor,title,revision FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
        .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role = sharing::role(&mut tx,who,id,&groups).await?;
    let answer = if matches!(query.operation, Some(Operation::Sharing)) {
        if role != "owner" { return Err(DENIED); }
        let entries = sharing::grants(&mut tx,who,id).await?;
        tx.commit().await?;
        let answer = sharing::named(app,who,id,entries).await?;
        return Ok(Some(Json(answer).into_response().map(|body| json::hold(body,memory))));
    } else if matches!(query.operation,Some(Operation::Comment)) {
        comments::list(&mut tx,who,id,&role,query.sheet.as_deref().ok_or(INVALID)?).await?
    } else if query.history {
        if !reading::earlier(&role) { return Err(DENIED); }
        let entries: Vec<Value> = sqlx::query_scalar(
            "SELECT jsonb_build_object('revision',history.revision,'changedAt',history.changed_at,'actor',history.actor)
             FROM (
                SELECT DISTINCT ON (revision) * FROM (
                    SELECT revision,changed_at,actor FROM workbook_edit WHERE organization=$1 AND workbook_id=$3
                    UNION ALL
                    -- A block of edits can only be opened with the copy before it. Every block has a revision, so 51 are enough.
                    SELECT coalesce(e.revision,first_revision),coalesce(e.changed_at,block.changed_at),coalesce(e.actor,block.actor) FROM (
                        SELECT edits,first_revision,changed_at,actor FROM workbook_edit_archive a WHERE organization=$1 AND workbook_id=$3
                            AND ($4::bigint IS NULL OR first_revision<$4) AND EXISTS (SELECT FROM workbook_revision r
                                WHERE r.organization=$1 AND r.actor=$2 AND r.workbook_id=$3 AND r.revision=coalesce(a.base,a.first_revision-1))
                        ORDER BY last_revision DESC LIMIT 51
                    ) block LEFT JOIN LATERAL jsonb_to_recordset(edits) AS e(revision bigint,changed_at timestamptz,actor uuid) ON true
                    UNION ALL
                    SELECT revision,changed_at,changed_by FROM workbook_snapshot
                    WHERE organization=$1 AND actor=$2 AND workbook_id=$3
                ) every WHERE $4::bigint IS NULL OR revision<$4 ORDER BY revision DESC,changed_at LIMIT 51
             ) history ORDER BY revision DESC")
            .bind(org).bind(owner).bind(id).bind(query.before).fetch_all(&mut *tx).await?;
        let after = (entries.len()>50).then(|| entries[49]["revision"].clone());
        // Whether a copy from before a large change of the newest state would find no place.
        let paused: bool = sqlx::query_scalar(
            "SELECT pg_column_size(content)+history_bytes[3]-(SELECT coalesce(sum(r.bytes),0) FROM workbook_revision r
                 WHERE (r.organization,r.actor,r.workbook_id)=(w.organization,w.actor,w.id) AND r.kind=3 AND r.kept_at<now()-interval '30 days')
                 > history_share($1,$2)
             FROM workbook w WHERE organization=$1 AND id=$2")
            .bind(org).bind(id).fetch_one(&mut *tx).await?;
        json!({"items":entries.into_iter().take(50).collect::<Vec<_>>(),"before":after,"paused":paused})
    } else {
        let (version,offset) = (query.version.ok_or(INVALID)?,query.offset.ok_or(INVALID)?);
        let Some((data,rest)) = reading::part(&mut tx,who,id,version,offset).await? else {
            // The part kept for this member has expired, and the workbook has changed since.
            if version<revision && !reading::earlier(&role) { return Err(STALE); }
            return Ok(None);
        };
        chunk(id,version,&title,&role,offset,&data,rest)
    };
    tx.commit().await?;
    Ok(Some(Json(answer).into_response().map(|body| json::hold(body,memory))))
}

/// The largest answer in one piece. A larger workbook is read in parts.
const MAX_ANSWER: usize = 4 * 1024 * 1024;
/// Memory for one part of a workbook, with its encoded copies, or for a list.
const ANSWER: usize = 2 * 1024 * 1024;

async fn content(app: &App, who: &Claims, id: Uuid, query: Selection) -> Result<Response,Fault> {
    let org = &who.organization_id;
    let whole = !matches!(query.operation,Some(Operation::Chunk));
    let groups = sharing::decide(app,who,id).await?;
    let memory = json::ANSWERS.reserve(Some(who.sub),if whole { MAX_ANSWER } else { ANSWER }).await?;
    let room = reading::reserve(app,who,id,query.version,0).await?;
    let mut tx = app.db.begin().await?;
    let (owner, title, revision): (Uuid,String,i64) = sqlx::query_as(
        "SELECT actor,title,revision FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
        .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role = sharing::role(&mut tx,who,id,&groups).await?;
    if let Some(version) = query.version {
        if version<1 || version>revision { return Err(MISSING); }
        if version<revision && !reading::earlier(&role) { return Err(DENIED); }
    }
    room.fits(&mut tx,who,id,query.version,0).await?;
    let (stored, title, revision) = match query.version {
        Some(version) => {
            let stored = at_revision(&mut tx,org,owner,id,version).await?;
            let title = stored.book()?.title.ok_or(INVALID)?;
            (stored,title,version)
        }
        None => (present(&mut tx,org,id).await?,title,revision),
    };
    let encoded = stored.text()?;
    if !whole {
        let offset = query.offset.unwrap_or_default();
        if offset>0 && query.version.is_none() { return Err(INVALID); }
        let remaining = encoded.as_bytes().get(offset..).ok_or(INVALID)?;
        let length = remaining.len().min(reading::CHUNK);
        if length<remaining.len() { reading::begin(&mut tx,who,id,revision,encoded.as_bytes()).await?; }
        tx.commit().await?;
        let answer = chunk(id,revision,&title,&role,offset,&remaining[..length],remaining.len()-length);
        return Ok(Json(answer).into_response().map(|body| json::hold(body,memory)));
    }
    let head = json!({"id":id,"revision":revision,"title":title,"role":role}).to_string();
    let head = format!("{},\"content\":",head.trim_end_matches('}'));
    if head.len()+encoded.len()+1>MAX_ANSWER {
        return Err(Fault(StatusCode::PAYLOAD_TOO_LARGE,"USE_WORKBOOK_CHUNKS","Open this workbook using its bounded loading route."));
    }
    Ok(([(header::CONTENT_TYPE,"application/json")],json::answer([head,encoded,"}".into()],memory)).into_response())
}

fn chunk(id: Uuid, revision: i64, title: &str, role: &str, offset: usize, data: &[u8], rest: usize) -> Value {
    json!({
        "id":id,"revision":revision,"title":title,"role":role,"offset":offset,
        "nextOffset":(rest>0).then_some(offset+data.len()),
        "contentChunk":URL_SAFE_NO_PAD.encode(data),
    })
}

pub(super) async fn office_listing(app: &App, who: &Claims, search: &str, after: Option<Uuid>, count: i64)
    -> Result<Vec<fp_office_provider::Resource>,Fault>
{
    let query = Selection {view:View::Accessible,search:search.into(),after,..Selection::default()};
    Ok(listing(app,who,query,count).await?.into_iter().map(|row| fp_office_provider::Resource {
        id:row.id,title:row.title,updated_at:row.updated_at,role:row.role,
    }).collect())
}

async fn listing(app: &App, who: &Claims, query: Selection, count: i64) -> Result<Vec<Summary>,Fault> {
    if (query.view != View::Accessible && query.search.len()>256) || query.search.chars().any(char::is_control) { return Err(INVALID); }
    let (cursor, order) = match query.sort {
        Sort::Modified => ("(w.updated_at,w.id)<(c.updated_at,c.id)","w.updated_at DESC,w.id DESC"),
        Sort::Name => ("(lower(w.title),w.id)>(lower(c.title),c.id)","lower(w.title),w.id"),
    };
    let matched = if query.view == View::Personal { Vec::new() } else { sharing::listing_groups(app, who).await? };
    let view = match query.view {
        View::Personal => "w.actor=$2",
        View::Shared => "w.actor<>$2",
        View::Recent => "w.updated_at>=now()-interval '30 days'",
        View::Starred => "star.actor IS NOT NULL",
        View::Accessible => "TRUE",
    };
    let sql = format!("SELECT w.id,w.title,w.revision,w.updated_at,
        workbook_role($1,w.id,$2,$5) AS role,star.actor IS NOT NULL AS starred,w.preview FROM workbook w
        LEFT JOIN workbook_star star ON (star.organization,star.workbook_id,star.actor)=(w.organization,w.id,$2)
        LEFT JOIN workbook c ON c.organization=$1 AND c.id=$4 AND c.deleted_at IS NULL
          AND workbook_role($1,c.id,$2,$5) IS NOT NULL
        WHERE w.organization=$1 AND w.deleted_at IS NULL AND ({view})
          AND workbook_role($1,w.id,$2,$5) IS NOT NULL
          AND ($3='' OR strpos(lower(w.title),lower($3))>0) AND ($4::uuid IS NULL OR {cursor})
        ORDER BY {order} LIMIT $6");
    Ok(sqlx::query_as(&sql).bind(&who.organization_id).bind(who.sub)
        .bind(query.search.trim()).bind(query.after).bind(matched).bind(count).fetch_all(&app.db).await?)
}
