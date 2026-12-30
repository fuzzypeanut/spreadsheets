//! Tables and pictures of a workbook for other applications: the interface fp.content.provider 1.0 (PRD 0101).
//!
//! The service has no calculator. The browser of a member stores the finished result, and it is untrusted here on writing
//! and on reading. A result says at which revision its values and its place in the workbook were right.
use super::*;
use json::{ANSWERS, WORK, at_most};
use sqlx::PgConnection;
use axum::extract::{Path as RoutePath, rejection::JsonRejection};
use base64::engine::general_purpose::STANDARD;

const CHANGED: Fault = Fault(StatusCode::CONFLICT, "CONTENT_CHANGED", "This content or its workbook has changed. Read it again.");
const TOO_MANY: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "CONTENT_LIMIT", "Other applications already show too much content of this workbook.");
const TOO_LARGE: Fault = Fault(StatusCode::UNPROCESSABLE_ENTITY, "CONTENT_TOO_LARGE", "This content is too large for other applications.");
const UNAVAILABLE_CONTENT: Fault = Fault(StatusCode::NOT_FOUND, "CONTENT_UNAVAILABLE", "This content is not available.");
const NOT_CURRENT: Fault = Fault(StatusCode::CONFLICT, "NOT_CURRENT", "This content has not been worked out again since the workbook changed.");
const TRY_AGAIN: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "TRY_AGAIN", "This content cannot be read now.");

const MAX_TABLE: usize = 1024 * 1024;
const MAX_PICTURE: usize = 2 * 1024 * 1024;
/// A picture as base64, with everything around it.
pub(super) const MAX_BODY: usize = MAX_PICTURE.div_ceil(3) * 4 + 16 * 1024;
const SHARED: i64 = 50;
const SHARED_BYTES: i64 = 16 * 1024 * 1024;
const PRIVATE: i64 = 10;
const MEMBER_BYTES: i64 = 64 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "kind", deny_unknown_fields)]
enum Source {
    #[serde(rename_all = "camelCase")]
    Range { sheet: String, r1: u32, c1: u32, r2: u32, c2: u32, #[serde(default)] header_row: bool, #[serde(default)] header_column: bool },
    Chart { sheet: String, chart: String },
}
impl Source {
    fn valid(&self) -> bool {
        let id = |id: &str| !id.is_empty() && id.len() <= 128 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
        match self {
            Self::Range {sheet,r1,c1,r2,c2,..} => id(sheet) && r1 <= r2 && *r2 < 1_048_576 && c1 <= c2 && *c2 < 16_384,
            Self::Chart {sheet,chart} => id(sheet) && id(chart),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind { Table, Picture }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Content { kind: Kind, name: String, alt: String, mark: String, table: Option<Table>, picture: Option<Picture> }

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Table { columns: usize, #[serde(deserialize_with = "at_most::<_, _, 200>")] rows: Vec<Row> }
#[derive(Serialize, Deserialize)]
#[serde(transparent)]
struct Row(#[serde(deserialize_with = "at_most::<_, _, 50>")] Vec<Cell>);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cell {
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")] header: Option<Header>,
    #[serde(skip_serializing_if = "Option::is_none")] align: Option<Align>,
    #[serde(default, skip_serializing_if = "is_default")] bold: bool,
    #[serde(default, skip_serializing_if = "is_default")] italic: bool,
    #[serde(default = "one", skip_serializing_if = "is_one")] colspan: usize,
    #[serde(default = "one", skip_serializing_if = "is_one")] rowspan: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Header { Column, Row }
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Align { Left, Center, Right }
fn one() -> usize { 1 }
fn is_one(number: &usize) -> bool { *number == 1 }
fn is_default(value: &bool) -> bool { !value }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Picture { png: String, #[serde(default = "unscaled")] scale: f64 }
fn unscaled() -> f64 { 1.0 }

impl Table {
    /// Every place of the grid is covered once, and no span leaves the grid.
    fn valid(&self) -> bool {
        if self.rows.is_empty() || !(1..=50).contains(&self.columns) { return false; }
        let mut taken = vec![false; self.columns * self.rows.len()];
        for (row, cells) in self.rows.iter().enumerate() {
            let mut column = 0;
            for cell in &cells.0 {
                while column < self.columns && taken[row * self.columns + column] { column += 1; }
                if cell.colspan == 0 || cell.rowspan == 0 || cell.colspan > self.columns - column || cell.rowspan > self.rows.len() - row
                    || cell.text.chars().count() > 32_767 || cell.text.chars().any(|c| c.is_control() && c != '\n') { return false; }
                for r in row..row + cell.rowspan {
                    for place in &mut taken[r * self.columns + column..r * self.columns + column + cell.colspan] {
                        if std::mem::replace(place, true) { return false; }
                    }
                }
            }
        }
        taken.into_iter().all(|place| place)
    }

    fn parse(body: &[u8]) -> Option<Self> { serde_json::from_slice::<Self>(body).ok().filter(Self::valid) }
}

/// Text for people, without controls and without characters that change the direction of what follows.
fn label(text: &str, most: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= most
        && !text.chars().any(|c| c.is_control() || matches!(c as u32, 0x61c | 0x200e | 0x200f | 0x202a..=0x202e | 0x2066..=0x2069))
}

/// A content that may be stored.
struct Accepted { kind: Kind, name: String, alt: String, mark: String, body: Vec<u8>, scale: f64 }

impl Content {
    fn accept(self) -> Result<Accepted,Fault> {
        if !label(&self.name,200) || !label(&self.alt,1000) || self.mark.len() > 64 || !self.mark.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(INVALID);
        }
        let (body, scale) = match (self.kind,self.table,self.picture) {
            (Kind::Table,Some(table),None) if table.valid() => {
                let body = serde_json::to_vec(&table).map_err(|_| INVALID)?;
                if body.len() + self.name.len() + self.alt.len() + 4096 > MAX_TABLE { return Err(TOO_LARGE); }
                (body,1.0)
            }
            (Kind::Picture,None,Some(picture)) if (1.0..=4.0).contains(&picture.scale) => {
                let file = STANDARD.decode(picture.png).map_err(|_| INVALID)?;
                if file.len() > MAX_PICTURE { return Err(TOO_LARGE); }
                (png(&file).ok_or(INVALID)?.0,picture.scale)
            }
            _ => return Err(INVALID),
        };
        Ok(Accepted {kind:self.kind,name:self.name,alt:self.alt,mark:self.mark,body,scale})
    }
}

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut n = 0;
    while n < 256 {
        let (mut c, mut k) = (n as u32, 0);
        while k < 8 { c = if c & 1 == 1 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }; k += 1; }
        table[n] = c;
        n += 1;
    }
    table
}
static CRC: [u32; 256] = crc_table();
fn crc(bytes: &[u8]) -> u32 { !bytes.iter().fold(!0u32,|c,b| CRC[((c ^ *b as u32) & 0xff) as usize] ^ (c >> 8)) }

/// The same picture with only the parts that make it up, and its size. Nothing for a file that is broken, too large in
/// pixels or goes on after its end. The pixels stay packed: who shows them knows their number from here.
fn png(file: &[u8]) -> Option<(Vec<u8>,u32,u32)> {
    const START: &[u8] = b"\x89PNG\r\n\x1a\n";
    let mut rest = file.strip_prefix(START)?;
    let mut kept = Vec::with_capacity(file.len());
    kept.extend_from_slice(START);
    let (mut size, mut color, mut palette, mut data, mut seen) = ((0u32,0u32),0u8,false,0u8,Vec::<[u8;4]>::new());
    loop {
        let length = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
        let name: [u8;4] = rest.get(4..8)?.try_into().ok()?;
        let end = length.checked_add(12)?;
        let part = rest.get(..end)?;
        let body = &part[8..8 + length];
        if crc(&part[4..8 + length]).to_be_bytes() != part[8 + length..] { return None; }
        rest = &rest[end..];
        if size.0 == 0 && &name != b"IHDR" { return None; }
        // The data stands in one piece.
        if data == 1 && &name != b"IDAT" { data = 2; }
        if matches!(&name,b"IHDR" | b"PLTE" | b"tRNS" | b"gAMA" | b"sRGB" | b"pHYs") {
            if seen.contains(&name) || data != 0 { return None; }
            seen.push(name);
        }
        match &name {
            b"IHDR" => {
                if length != 13 { return None; }
                size = (u32::from_be_bytes(body[..4].try_into().ok()?),u32::from_be_bytes(body[4..8].try_into().ok()?));
                color = body[9];
                let depth = matches!((color,body[8]),(0,1 | 2 | 4 | 8 | 16) | (3,1 | 2 | 4 | 8) | (2 | 4 | 6,8 | 16));
                if !depth || body[10] != 0 || body[11] != 0 || body[12] > 1 || !(1..=8192).contains(&size.0)
                    || !(1..=8192).contains(&size.1) || size.0 as u64 * size.1 as u64 > 16_000_000 { return None; }
            }
            b"PLTE" => {
                if length == 0 || length % 3 != 0 || length > 768 || matches!(color,0 | 4) || seen.contains(b"tRNS") { return None; }
                palette = true;
            }
            b"tRNS" => if match color { 0 => length != 2, 2 => length != 6, 3 => !palette || length > 256, _ => true } { return None; },
            b"gAMA" => if length != 4 || palette { return None; },
            b"sRGB" => if length != 1 || body[0] > 3 || palette { return None; },
            b"pHYs" => if length != 9 { return None; },
            b"IDAT" => {
                if data == 2 || (color == 3 && !palette) { return None; }
                data = 1;
            }
            b"IEND" => {
                if length != 0 || data == 0 || !rest.is_empty() { return None; }
                kept.extend_from_slice(part);
                return Some((kept,size.0,size.1));
            }
            // An unknown part that a reader must understand. The others are left out: text, EXIF, animation.
            _ => if name[0] & 0x20 == 0 { return None; } else { continue },
        }
        kept.extend_from_slice(part);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct New { shared: bool, source: Source, revision: i64, content: Content }

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    /// A person chose the place again.
    Choose,
    /// The place is known, with new content, the same content, content that is not ready yet, or too much of it.
    Store, Same, Later, Large,
    /// The place is gone from the workbook.
    Gone,
    /// Other applications no longer show it.
    Remove,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change { id: Uuid, action: Action, #[serde(default)] from: i64, #[serde(default)] revision: i64, source: Option<Source>, content: Option<Content> }

/// The memory for a body and what is made from it.
fn memory(bytes: usize) -> usize { bytes * 6 + 64 * 1024 }

async fn locked(db: &mut PgConnection, who: &Claims, id: Uuid, groups: &sharing::Groups) -> Result<(i64,String),Fault> {
    // A save waits until this has ended, so the revision stays.
    let revision = sqlx::query_scalar("SELECT revision FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
        .bind(&who.organization_id).bind(id).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    Ok((revision,sharing::role(db,who,id,groups).await?))
}

/// What is stored of one workbook, without the content, for the editor that keeps it current.
pub(super) async fn list(State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>) -> Result<Response,Fault> {
    let who = actor(&app,&headers).await?;
    let groups = sharing::decide(&app,&who,id).await?;
    let mut db = app.db.acquire().await?;
    let role = sharing::role(&mut db,&who,id,&groups).await?;
    let results: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id',id,'shared',shared,'source',source,'place',place_revision,
            'revision',revision,'state',state,'name',name,'mark',mark,'takenAt',taken_at)
         FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND ((shared AND $4) OR (actor=$3 AND expires_at>now()))
         ORDER BY taken_at DESC,id")
        .bind(&who.organization_id).bind(id).bind(who.sub).bind(reading::earlier(&role)).fetch_all(&mut *db).await?;
    Ok(([(header::CACHE_CONTROL,"no-store")],Json(json!({"results":results}))).into_response())
}

/// Stores a result for a choice in the picker. The same place gives the same reference.
pub(super) async fn add(State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>, bytes: Bytes) -> Result<Response,Fault> {
    let who = actor(&app,&headers).await?;
    let request = books::unique_header(&headers,"idempotency-key").and_then(|x| Uuid::parse_str(x).ok()).ok_or(INVALID)?;
    let groups = sharing::decide(&app,&who,id).await?;
    let _room = WORK.reserve(Some(who.sub),memory(bytes.len())).await?;
    let digest = Sha256::digest([b"content".as_slice(),id.as_bytes(),&bytes].concat()).to_vec();
    let new: New = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if !new.source.valid() { return Err(INVALID); }
    let content = new.content.accept()?;
    let org = &who.organization_id;
    let mut tx = app.db.begin().await?;
    // One at a time for each member, and below for each workbook, so that the limits hold.
    lock(&mut tx,&format!("{org}/{}/content",who.sub)).await?;
    let (revision,role) = locked(&mut tx,&who,id,&groups).await?;
    if new.shared && !reading::earlier(&role) { return Err(DENIED); }
    if let Some((old,response)) = sqlx::query_as::<_,(Vec<u8>,Value)>(
        "SELECT request_hash,response FROM workbook_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3")
        .bind(org).bind(who.sub).bind(request).fetch_optional(&mut *tx).await?
    {
        return if old == digest { Ok((StatusCode::CREATED,Json(response)).into_response()) } else { Err(REPLAY) };
    }
    if new.revision != revision { return Err(CHANGED); }
    lock(&mut tx,&format!("{org}/{id}/content")).await?;
    // Not for a result whose place may have moved since. Its reference would then show something else.
    let known: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND shared=$3 AND (shared OR (actor=$4 AND expires_at>now()))
            AND source=$5 AND place_revision=$6 AND state<>'gone' ORDER BY taken_at DESC LIMIT 1")
        .bind(org).bind(id).bind(new.shared).bind(who.sub).bind(json!(new.source)).bind(revision).fetch_optional(&mut *tx).await?;
    if let Some(result) = known {
        store(&mut tx,&who,result,Some(&new.source),revision,&content).await?;
        limits(&mut tx,&who,id,who.sub).await?;
        tx.commit().await?;
        return Ok((StatusCode::CREATED,Json(json!({"id":result}))).into_response());
    }
    let result = Uuid::new_v4();
    sqlx::query("INSERT INTO workbook_content(organization,workbook_id,id,actor,stored_by,shared,source,place_revision,revision,state,kind,name,alt,body,scale,mark,expires_at)
        VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$7,'ready',$8,$9,$10,$11,$12,$13,CASE WHEN $5 THEN NULL ELSE now()+interval '30 days' END)")
        .bind(org).bind(id).bind(result).bind(who.sub).bind(new.shared).bind(json!(new.source)).bind(revision)
        .bind(name_of(content.kind)).bind(&content.name).bind(&content.alt).bind(&content.body).bind(content.scale).bind(&content.mark)
        .execute(&mut *tx).await?;
    if !new.shared {
        // The oldest gives way. A private result is a fixed copy, which the other application already has.
        sqlx::query("DELETE FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND actor=$3 AND NOT shared AND id IN (
            SELECT id FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND actor=$3 AND NOT shared ORDER BY id=$5 DESC,taken_at DESC OFFSET $4)")
            .bind(org).bind(id).bind(who.sub).bind(PRIVATE).bind(result).execute(&mut *tx).await?;
    }
    limits(&mut tx,&who,id,who.sub).await?;
    let response = json!({"id":result});
    books::record(&mut tx,&who,request,id,&digest,"content",&response).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED,Json(response)).into_response())
}

fn name_of(kind: Kind) -> &'static str { match kind { Kind::Table => "table", Kind::Picture => "picture" } }

async fn lock(db: &mut PgConnection, name: &str) -> Result<(),Fault> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))").bind(name).execute(db).await?;
    Ok(())
}

/// Runs after the change, which its transaction takes back on a refusal.
async fn limits(db: &mut PgConnection, who: &Claims, id: Uuid, member: Uuid) -> Result<(),Fault> {
    let (count,bytes): (i64,i64) = sqlx::query_as("SELECT count(*),coalesce(sum(bytes),0)::bigint FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND shared")
        .bind(&who.organization_id).bind(id).fetch_one(&mut *db).await?;
    if count > SHARED || bytes > SHARED_BYTES { return Err(TOO_MANY); }
    let bytes: i64 = sqlx::query_scalar("SELECT coalesce(sum(bytes),0)::bigint FROM workbook_content WHERE organization=$1 AND actor=$2")
        .bind(&who.organization_id).bind(member).fetch_one(db).await?;
    if bytes > MEMBER_BYTES { Err(TOO_MANY) } else { Ok(()) }
}

async fn store(db: &mut PgConnection, who: &Claims, result: Uuid, source: Option<&Source>, revision: i64, content: &Accepted) -> Result<(),Fault> {
    sqlx::query("UPDATE workbook_content SET stored_by=$3,source=coalesce($4,source),place_revision=$5,revision=$5,state='ready',
            kind=$6,name=$7,alt=$8,body=$9,scale=$10,mark=$11,taken_at=now(),expires_at=CASE WHEN shared THEN NULL ELSE now()+interval '30 days' END
        WHERE organization=$1 AND id=$2")
        .bind(&who.organization_id).bind(result).bind(who.sub).bind(source.map(|source| json!(source))).bind(revision)
        .bind(name_of(content.kind)).bind(&content.name).bind(&content.alt).bind(&content.body).bind(content.scale).bind(&content.mark)
        .execute(db).await?;
    Ok(())
}

/// Brings a stored result to the present workbook. It names the revision at which its editor knew the place to be right.
/// The reference stands in the body, so that no access log has it.
pub(super) async fn change(State(app): State<Arc<App>>, headers: HeaderMap, RoutePath(id): RoutePath<Uuid>, bytes: Bytes) -> Result<Response,Fault> {
    let who = actor(&app,&headers).await?;
    let groups = sharing::decide(&app,&who,id).await?;
    let _room = WORK.reserve(Some(who.sub),memory(bytes.len())).await?;
    let Change {id: result,action,from,revision,source,content} = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if action == Action::Remove {
        let request = books::unique_header(&headers,"idempotency-key").and_then(|x| Uuid::parse_str(x).ok()).ok_or(INVALID)?;
        return remove(&app,&who,id,result,request,&groups).await;
    }
    if source.as_ref().is_some_and(|source| !source.valid()) || (source.is_none() && action == Action::Choose)
        || content.is_some() != matches!(action,Action::Choose | Action::Store) { return Err(INVALID); }
    let content = content.map(Content::accept).transpose()?;
    let mut tx = app.db.begin().await?;
    // The bytes count for the member who chose the result. That never changes. The locks have the same order as in add.
    let owner: Option<Uuid> = sqlx::query_scalar("SELECT actor FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND id=$3")
        .bind(&who.organization_id).bind(id).bind(result).fetch_optional(&mut *tx).await?;
    if let Some(owner) = owner { lock(&mut tx,&format!("{}/{owner}/content",who.organization_id)).await?; }
    let (present,role) = locked(&mut tx,&who,id,&groups).await?;
    lock(&mut tx,&format!("{}/{id}/content",who.organization_id)).await?;
    let (shared,member,place,stored,state,kind,bytes): (bool,Uuid,i64,i64,String,String,i32) = sqlx::query_as(
        "SELECT shared,actor,place_revision,revision,state,source->>'kind',bytes FROM workbook_content
         WHERE organization=$1 AND workbook_id=$2 AND id=$3 AND (shared OR expires_at>now())")
        .bind(&who.organization_id).bind(id).bind(result).fetch_optional(&mut *tx).await?.ok_or(UNAVAILABLE_CONTENT)?;
    if if shared { !reading::earlier(&role) } else { member != who.sub } { return Err(UNAVAILABLE_CONTENT); }
    // Another editor was here since, or the workbook has gone on. The caller reads the list and decides again.
    if from != place || revision < place || revision < stored || revision > present { return Err(CHANGED); }
    // A range that is gone comes back only through a person. A chart has its own ID, so undo can bring it back.
    if action != Action::Choose && kind == "range" && state == "gone" { return Err(CHANGED); }
    let org = &who.organization_id;
    match action {
        Action::Choose | Action::Store => {
            let content = content.as_ref().ok_or(INVALID)?;
            store(&mut tx,&who,result,source.as_ref(),revision,content).await?;
            // What does not grow always has its place.
            if content.body.len() > bytes as usize { limits(&mut tx,&who,id,member).await?; }
        }
        Action::Remove => return Err(INVALID),
        Action::Gone | Action::Large => {
            let state = if action == Action::Gone { "gone" } else { "large" };
            sqlx::query("UPDATE workbook_content SET stored_by=$3,source=coalesce($4,source),place_revision=$5,revision=$5,state=$6,body=NULL,mark='',taken_at=now()
                WHERE organization=$1 AND id=$2")
                .bind(org).bind(result).bind(who.sub).bind(source.map(|source| json!(source))).bind(revision).bind(state).execute(&mut *tx).await?;
        }
        Action::Same | Action::Later => {
            if state != "ready" { return Err(CHANGED); }
            sqlx::query("UPDATE workbook_content SET stored_by=$3,source=coalesce($4,source),place_revision=$5,
                    revision=CASE WHEN $6 THEN $5 ELSE revision END,taken_at=CASE WHEN $6 THEN now() ELSE taken_at END
                WHERE organization=$1 AND id=$2")
                .bind(org).bind(result).bind(who.sub).bind(source.map(|source| json!(source))).bind(revision).bind(action == Action::Same)
                .execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(Json(json!({"saved":true})).into_response())
}

/// Ends a result. Doing it again changes nothing, and tells nobody whether it was there.
async fn remove(app: &App, who: &Claims, id: Uuid, result: Uuid, request: Uuid, groups: &sharing::Groups) -> Result<Response,Fault> {
    let mut tx = app.db.begin().await?;
    let (_,role) = locked(&mut tx,who,id,groups).await?;
    let gone = sqlx::query("DELETE FROM workbook_content WHERE organization=$1 AND workbook_id=$2 AND id=$3 AND CASE WHEN shared THEN $5 ELSE actor=$4 END")
        .bind(&who.organization_id).bind(id).bind(result).bind(who.sub).bind(reading::earlier(&role)).execute(&mut *tx).await?.rows_affected();
    if gone > 0 {
        let digest = Sha256::digest([b"content-remove".as_slice(),id.as_bytes(),result.as_bytes()].concat()).to_vec();
        books::record(&mut tx,who,request,id,&digest,"content-remove",&json!({"saved":true})).await?;
    }
    tx.commit().await?;
    Ok(Json(json!({"saved":true})).into_response())
}

#[derive(Deserialize)]
pub(super) struct Read { reference: String }

/// The operation of the interface. Every refusal has one of its codes.
pub(super) async fn read(State(app): State<Arc<App>>, headers: HeaderMap, body: Result<Json<Read>,JsonRejection>) -> Response {
    let answer = async {
        let who = actor(&app,&headers).await?;
        let Json(Read {reference}) = body.map_err(|_| INVALID)?;
        if reference.is_empty() || reference.len() > 512 || !reference.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:~-".contains(&c)) {
            return Err(INVALID);
        }
        let answer = found(&app,&who,&reference).await;
        // Content that is only out of date is no question of access.
        if let Err(Fault(StatusCode::NOT_FOUND,..)) = &answer { refused(&app,&who,&reference).await; }
        answer
    }.await;
    let mut response = match answer {
        Ok(response) => response,
        Err(fault) if fault.0 == StatusCode::SERVICE_UNAVAILABLE => TRY_AGAIN.into_response(),
        Err(fault) if fault.0 == StatusCode::NOT_FOUND => UNAVAILABLE_CONTENT.into_response(),
        Err(fault) => fault.into_response(),
    };
    response.headers_mut().insert(header::CACHE_CONTROL,header::HeaderValue::from_static("no-store"));
    response
}

/// Makes the request IDs of these records unknown to members. An ID that a member could work out could be used first, for a
/// change of their own, and the record would be missing. Another process records the same refusal once more.
static UNKNOWN: std::sync::LazyLock<Uuid> = std::sync::LazyLock::new(Uuid::new_v4);

fn refusal(key: Uuid, book: Uuid, minute: i64) -> (Uuid,Vec<u8>) {
    let request = Sha256::digest([b"content-refused".as_slice(),key.as_bytes(),book.as_bytes(),&minute.to_be_bytes()].concat());
    let known = Sha256::digest([b"content-refused".as_slice(),book.as_bytes(),&minute.to_be_bytes()].concat());
    (Uuid::from_slice(&request[..16]).expect("sixteen bytes"),known.to_vec())
}

/// Records that this member may not read content that exists, at most once a minute for a workbook. The platform records no
/// refused calls of a browser, and a browser could leave them out.
async fn refused(app: &App, who: &Claims, reference: &str) {
    let Ok(result) = Uuid::parse_str(reference) else { return; };
    let written = async {
        // What has expired and what a deleted workbook had is gone, not forbidden.
        let book: Option<Uuid> = sqlx::query_scalar("SELECT workbook_id FROM workbook_content c WHERE organization=$1 AND id=$2 AND state<>'gone'
                AND (shared OR expires_at>now())
                AND EXISTS(SELECT 1 FROM workbook w WHERE w.organization=c.organization AND w.id=c.workbook_id AND w.deleted_at IS NULL)")
            .bind(&who.organization_id).bind(result).fetch_optional(&app.db).await?;
        let Some(book) = book else { return Ok(()); };
        let minute = chrono::Utc::now().timestamp() / 60;
        let (request,digest) = refusal(*UNKNOWN,book,minute);
        sqlx::query("INSERT INTO workbook_mutation (organization,actor,request_id,workbook_id,request_hash,action,response,audit_id)
                     VALUES ($1,$2,$3,$4,$5,'content-refused','{}',$6) ON CONFLICT (organization,actor,request_id) DO NOTHING")
            .bind(&who.organization_id).bind(who.sub).bind(request).bind(book).bind(&digest).bind(Uuid::new_v4()).execute(&app.db).await?;
        Ok::<_,sqlx::Error>(())
    }.await;
    if written.is_err() { eprintln!("Spreadsheets: a refused read of content was not recorded"); }
}

/// Where a reference leads, for who opens its source here.
pub(super) async fn source(State(app): State<Arc<App>>, headers: HeaderMap, Json(Read {reference}): Json<Read>) -> Result<Response,Fault> {
    let who = actor(&app,&headers).await?;
    let result = Uuid::parse_str(&reference).map_err(|_| UNAVAILABLE_CONTENT)?;
    let row: Option<(Uuid,Value,bool)> = sqlx::query_as("SELECT workbook_id,source,
        EXISTS(SELECT 1 FROM workbook w WHERE w.organization=workbook_content.organization AND w.id=workbook_id AND w.revision=place_revision)
        FROM workbook_content WHERE organization=$1 AND id=$2 AND (shared OR (actor=$3 AND expires_at>now()))")
        .bind(&who.organization_id).bind(result).bind(who.sub).fetch_optional(&app.db).await?;
    let (book,source,current) = row.ok_or(UNAVAILABLE_CONTENT)?;
    let groups = sharing::decide(&app,&who,book).await?;
    match sharing::role(&mut *app.db.acquire().await?,&who,book,&groups).await {
        Ok(_) => Ok(([(header::CACHE_CONTROL,"no-store")],Json(json!({"workbook":book,"source":source,"current":current}))).into_response()),
        Err(fault) if fault.0 == StatusCode::NOT_FOUND => Err(UNAVAILABLE_CONTENT),
        Err(fault) => Err(fault),
    }
}

#[derive(sqlx::FromRow)]
struct Stored { shared: bool, current: bool, state: String, kind: String, name: String, alt: String, bytes: i32, scale: f64, taken_at: chrono::DateTime<chrono::Utc> }

async fn found(app: &App, who: &Claims, reference: &str) -> Result<Response,Fault> {
    let org = &who.organization_id;
    let result = Uuid::parse_str(reference).map_err(|_| UNAVAILABLE_CONTENT)?;
    let book: Uuid = sqlx::query_scalar("SELECT workbook_id FROM workbook_content WHERE organization=$1 AND id=$2 AND (shared OR (actor=$3 AND expires_at>now()))")
        .bind(org).bind(result).bind(who.sub).fetch_optional(&app.db).await?.ok_or(UNAVAILABLE_CONTENT)?;
    let groups = sharing::decide(app,who,book).await?;
    let mut tx = app.db.begin().await?;
    // The role, the revision and the content belong to the same moment. No lock, because the reader waits only 5 seconds.
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").execute(&mut *tx).await?;
    let role = sharing::role(&mut tx,who,book,&groups).await?;
    let stored: Stored = sqlx::query_as(
        "SELECT c.shared,c.revision=w.revision AS current,c.state,c.kind,c.name,c.alt,c.bytes,c.scale,c.taken_at
         FROM workbook_content c JOIN workbook w ON (w.organization,w.id)=(c.organization,c.workbook_id)
         WHERE c.organization=$1 AND c.id=$2 AND w.deleted_at IS NULL AND (c.shared OR (c.actor=$3 AND c.expires_at>now()))")
        .bind(org).bind(result).bind(who.sub).fetch_optional(&mut *tx).await?.ok_or(UNAVAILABLE_CONTENT)?;
    if stored.state == "gone" { return Err(UNAVAILABLE_CONTENT); }
    // Older values can hold what was removed before the workbook was shared. Earlier versions are closed to these members too.
    if stored.shared && !stored.current && !reading::earlier(&role) { return Err(NOT_CURRENT); }
    if stored.state == "large" { return Err(TOO_LARGE); }
    let table = stored.kind == "table";
    let mut memory = ANSWERS.reserve_now(Some(who.sub),stored.bytes as usize * if table { 8 } else { 4 } + 8192).await?;
    let body: Vec<u8> = sqlx::query_scalar("SELECT body FROM workbook_content WHERE organization=$1 AND id=$2")
        .bind(org).bind(result).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    // The same checks as on writing.
    if !label(&stored.name,200) || !label(&stored.alt,1000) { return Err(UNAVAILABLE_CONTENT); }
    let head = json!({"kind":stored.kind,"name":stored.name,"alt":stored.alt,"outdated":!stored.current,
        "takenAt":stored.taken_at.to_rfc3339_opts(chrono::SecondsFormat::Secs,true)}).to_string();
    let head = head.strip_suffix('}').ok_or(UNAVAILABLE_CONTENT)?;
    let content = if table {
        let table = Table::parse(&body).ok_or(UNAVAILABLE_CONTENT)?;
        format!("{head},\"table\":{}}}",serde_json::to_string(&table).map_err(|_| UNAVAILABLE_CONTENT)?)
    } else {
        let (file,width,height) = png(&body).ok_or(UNAVAILABLE_CONTENT)?;
        format!("{head},\"picture\":{{\"width\":{width},\"height\":{height},\"scale\":{},\"png\":\"{}\"}}}}",stored.scale,STANDARD.encode(file))
    };
    drop(body);
    memory.keep(content.len());
    Ok(([(header::CONTENT_TYPE,"application/json")],json::answer([content],memory)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(name: &[u8;4], body: &[u8]) -> Vec<u8> {
        let mut named = name.to_vec();
        named.extend_from_slice(body);
        [&(body.len() as u32).to_be_bytes()[..],&named,&crc(&named).to_be_bytes()].concat()
    }
    fn header(width: u32, height: u32, rest: [u8;5]) -> Vec<u8> {
        part(b"IHDR",&[&width.to_be_bytes()[..],&height.to_be_bytes(),&rest].concat())
    }
    fn file(parts: &[Vec<u8>]) -> Vec<u8> { [b"\x89PNG\r\n\x1a\n".to_vec(),parts.concat()].concat() }

    #[test]
    fn a_refusal_has_an_id_that_a_member_cannot_work_out() {
        let (key,book) = (Uuid::new_v4(),Uuid::new_v4());
        let first = refusal(key,book,7);
        assert_eq!(first,refusal(key,book,7));
        for (key,book,minute) in [(Uuid::new_v4(),book,7),(key,Uuid::new_v4(),7),(key,book,8)] {
            assert_ne!(refusal(key,book,minute).0,first.0);
        }
    }

    #[test]
    fn a_picture_keeps_only_what_makes_it_up() {
        // A picture of one pixel that another program wrote.
        let one = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==").unwrap();
        assert_eq!(png(&one),Some((one.clone(),1,1)));
        let (head,data,end) = (header(2,2,[8,2,0,0,0]),part(b"IDAT",b"x"),part(b"IEND",b""));
        let plain = file(&[head.clone(),data.clone(),data.clone(),end.clone()]);
        assert_eq!(png(&plain),Some((plain.clone(),2,2)));
        let extra = |name| part(name,b"secret");
        let full = file(&[head.clone(),extra(b"eXIf"),extra(b"acTL"),data.clone(),data.clone(),extra(b"tEXt"),end.clone()]);
        assert_eq!(png(&full),Some((plain.clone(),2,2)));

        let mut broken = plain.clone();
        *broken.last_mut().unwrap() ^= 1;
        let refused = [
            broken, [plain.clone(),vec![0]].concat(), plain[..plain.len()-1].to_vec(), plain[1..].to_vec(), Vec::new(),
            file(&[head.clone(),end.clone()]), file(&[data.clone(),end.clone()]),
            file(&[head.clone(),head.clone(),data.clone(),end.clone()]),
            file(&[head.clone(),data.clone(),extra(b"tEXt"),data.clone(),end.clone()]),
            file(&[head.clone(),extra(b"ABCD"),data.clone(),end.clone()]),
            file(&[head.clone(),data.clone(),part(b"gAMA",&[0;4]),end.clone()]),
            file(&[header(2,2,[8,3,0,0,0]),data.clone(),end.clone()]),
            file(&[header(0,2,[8,2,0,0,0]),data.clone(),end.clone()]),
            file(&[header(8193,1,[8,2,0,0,0]),data.clone(),end.clone()]),
            file(&[header(8000,8000,[8,2,0,0,0]),data.clone(),end.clone()]),
            file(&[header(2,2,[7,2,0,0,0]),data.clone(),end.clone()]),
            [&b"\x89PNG\r\n\x1a\n"[..],&[0xff;4],b"IHDR"].concat(),
        ];
        for (index,refused) in refused.iter().enumerate() { assert!(png(refused).is_none(),"file {index}"); }
    }

    #[test]
    fn a_table_covers_its_grid_once() {
        let table = |text: &str| Table::parse(text.as_bytes()).is_some();
        assert!(table(r#"{"columns":2,"rows":[[{"text":"a\nb","header":"column","align":"right","bold":true}, {"text":"","rowspan":2}],[{"text":"c"}]]}"#));
        assert!(table(r#"{"columns":2,"rows":[[{"text":"a","colspan":2,"rowspan":2}],[]]}"#));
        for refused in [
            r#"{"columns":2,"rows":[]}"#, r#"{"columns":0,"rows":[[]]}"#, r#"{"columns":51,"rows":[[{"text":"","colspan":51}]]}"#,
            r#"{"columns":2,"rows":[[{"text":"a"}]]}"#, r#"{"columns":1,"rows":[[{"text":"a"},{"text":"b"}]]}"#,
            r#"{"columns":1,"rows":[[{"text":"a","rowspan":2}]]}"#, r#"{"columns":1,"rows":[[{"text":"a","colspan":0}]]}"#,
            r#"{"columns":2,"rows":[[{"text":"a"},{"text":"b","rowspan":2}],[{"text":"c","colspan":2}]]}"#,
            r#"{"columns":1,"rows":[[{"text":"a","link":"https://example.test"}]]}"#, r#"{"columns":1,"rows":[[{"text":"a","align":"justify"}]]}"#,
            r#"{"columns":1,"rows":[[{"text":"a\t"}]]}"#, r#"{"columns":1,"rows":[[{"text":"a","colspan":18446744073709551615}]]}"#,
        ] { assert!(!table(refused),"{refused}"); }
        assert!(!table(&format!(r#"{{"columns":1,"rows":[{}[{{"text":""}}]]}}"#,r#"[{"text":""}],"#.repeat(200))));
        assert!(!table(&format!(r#"{{"columns":1,"rows":[[{{"text":"{}"}}]]}}"#,"x".repeat(32_768))));
    }

    #[test]
    fn a_name_is_plain_text() {
        assert!(label("Budget 2027 – März",200) && !label(" ",200) && !label("a\nb",200) && !label(&"x".repeat(201),200));
        for code in [0x202e_u32,0x2066,0x200f,0x61c] { assert!(!label(&format!("a{}b",char::from_u32(code).unwrap()),200)); }
    }
}
