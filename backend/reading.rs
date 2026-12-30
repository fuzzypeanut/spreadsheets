use super::*;
use json::{Permit, WORK};
use sqlx::PgConnection;

pub(super) const CHUNK: usize = 512 * 1024;
/// One member reads at most this many revisions in parts at the same time.
const KEPT: i64 = 4;

/// Only the owner and editors may read earlier versions. They can hold content that was removed before the workbook was shared.
pub(super) fn earlier(role: &str) -> bool { matches!(role, "owner" | "editor") }

/// Numbers such as 1e300 are stored with all their digits. Content that grows beyond this is refused when it is saved.
pub(super) const MAX_STORED: i32 = 40 * 1024 * 1024;

/// The memory for content of this size: the copies on the way from or to the database, and the list of cells.
pub(super) fn memory(content: usize) -> usize { content * 3 + book::cells_of(content) + 64 * 1024 }

/// Memory for the content that one request works on.
pub(super) struct Room { _permit: Permit, bytes: usize, content: usize }

/// For content that comes with the request. Must run before the request takes a database connection.
pub(super) async fn room(who: &Claims, content: usize) -> Result<Room,Fault> {
    let bytes = memory(content).min(WORK.total());
    Ok(Room {_permit:WORK.reserve(Some(who.sub),bytes).await?,bytes,content})
}

/// For a stored workbook, or one of its earlier versions, together with `more` bytes of changes.
pub(super) async fn reserve(app: &App, who: &Claims, id: Uuid, version: Option<i64>, more: usize) -> Result<Room,Fault> {
    let size = size(&mut *app.db.acquire().await?,who,id,version).await?;
    if size > MAX_STORED as usize * 2 { return Err(LIMIT); }
    // Edits that others save meanwhile fit into the room. `fits` checks that.
    room(who,size+more+size.min(1024*1024)).await
}

impl Room {
    /// For a request that stores the content and copies `other` bytes. It keeps the turn until its transaction has ended.
    pub(super) async fn turn(&self, other: usize) -> Result<Option<tokio::sync::SemaphorePermit<'static>>,Fault> { Ok(json::turn(self.content.max(other)).await?) }

    /// The workbook is locked now. It may have grown since the memory was reserved.
    pub(super) async fn fits(&self, db: &mut PgConnection, who: &Claims, id: Uuid, version: Option<i64>, more: usize) -> Result<(),Fault> {
        let needed = memory(size(db,who,id,version).await? + more).min(WORK.total());
        if self.bytes < needed { Err(UNAVAILABLE) } else { Ok(()) }
    }
}

/// The stored snapshot and the edits after it, up to the version. Zero for an unknown workbook, which is refused later.
pub(super) async fn size(db: &mut PgConnection, who: &Claims, id: Uuid, version: Option<i64>) -> Result<usize,Fault> {
    let size: Option<i64> = sqlx::query_scalar(
        "SELECT base.bytes
            + (SELECT coalesce(sum(delta_bytes),0) FROM workbook_edit WHERE organization=$1 AND workbook_id=$2
               AND revision>base.revision AND revision<=base.revision+$4 AND ($3::bigint IS NULL OR revision<=$3))
            + (SELECT coalesce(sum(edits_bytes+coalesce(delta_bytes,0)),0) FROM workbook_edit_archive WHERE organization=$1 AND workbook_id=$2
               AND last_revision>base.revision AND first_revision<=base.revision+$4 AND ($3::bigint IS NULL OR first_revision<=$3))
         FROM ((SELECT content_bytes::bigint AS bytes,checkpoint_revision AS revision FROM workbook
                WHERE organization=$1 AND id=$2 AND $3::bigint IS NULL)
               UNION ALL
               (SELECT content_bytes,revision FROM workbook_snapshot
                WHERE organization=$1 AND workbook_id=$2 AND revision<=$3 ORDER BY revision DESC LIMIT 1)) base")
        .bind(&who.organization_id).bind(id).bind(version).bind(edits::CHECKPOINT_INTERVAL).fetch_optional(db).await?;
    Ok(size.unwrap_or(0) as usize)
}

/// One part of a revision that this member began to read, with the number of bytes that follow it.
pub(super) async fn part(db: &mut PgConnection, who: &Claims, id: Uuid, revision: i64, offset: usize)
    -> Result<Option<(Vec<u8>,usize)>,Fault>
{
    let offset = i32::try_from(offset).map_err(|_| INVALID)?;
    let row: Option<(Vec<u8>,i32)> = sqlx::query_as(
        "SELECT substring(body FROM $5+1 FOR $6),octet_length(body) FROM workbook_reading
         WHERE organization=$1 AND actor=$2 AND workbook_id=$3 AND revision=$4 AND expires_at>now()")
        .bind(&who.organization_id).bind(who.sub).bind(id).bind(revision).bind(offset).bind(CHUNK as i32)
        .fetch_optional(db).await?;
    row.map(|(data,size)| {
        if offset > size { return Err(INVALID); }
        let rest = (size-offset) as usize-data.len();
        Ok((data,rest))
    }).transpose()
}

pub(super) async fn begin(db: &mut PgConnection, who: &Claims, id: Uuid, revision: i64, body: &[u8]) -> Result<(),Fault> {
    sqlx::query("INSERT INTO workbook_reading(organization,actor,workbook_id,revision,body) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (organization,actor,workbook_id,revision) DO UPDATE SET expires_at=excluded.expires_at")
        .bind(&who.organization_id).bind(who.sub).bind(id).bind(revision).bind(body).execute(&mut *db).await?;
    sqlx::query("DELETE FROM workbook_reading WHERE organization=$1 AND actor=$2 AND (workbook_id,revision) IN (
        SELECT workbook_id,revision FROM workbook_reading WHERE organization=$1 AND actor=$2
        ORDER BY expires_at DESC,workbook_id,revision OFFSET $3)")
        .bind(&who.organization_id).bind(who.sub).bind(KEPT).execute(db).await?;
    Ok(())
}

pub(super) async fn expire(db: PgPool) {
    loop {
        // A failure is repaired by the next round. Expired rows are never read.
        let _ = sqlx::query("DELETE FROM workbook_reading WHERE expires_at<=now()").execute(&db).await;
        let _ = sqlx::query("DELETE FROM workbook_content WHERE expires_at<=now()").execute(&db).await;
        // A new upload removes those of the same member at once. Others would stay for good.
        let _ = sqlx::query("DELETE FROM workbook_upload WHERE updated_at<now()-interval '1 day'").execute(&db).await;
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}
