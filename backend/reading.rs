use super::*;
use sqlx::PgConnection;

pub(super) const CHUNK: usize = 512 * 1024;
/// One member reads at most this many revisions in parts at the same time.
const KEPT: i64 = 4;

/// Only the owner and editors may read earlier versions. They can hold content that was removed before the workbook was shared.
pub(super) fn earlier(role: &str) -> bool { matches!(role, "owner" | "editor") }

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
        tokio::time::sleep(std::time::Duration::from_secs(300)).await;
    }
}
