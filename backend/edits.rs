use super::*;
use book::{Book, Delta};
use sqlx::PgConnection;

pub(super) const CHECKPOINT_INTERVAL: i64 = 16;
/// Edits of this size are joined into a new snapshot sooner, so that opening a workbook does not load many large ones.
pub(super) const CHECKPOINT_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_DELTA: usize = 2 * 1024 * 1024;

pub(super) const LIMIT: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "EDIT_LIMIT", "This edit is too large to save as one operation.");

pub(super) fn accept(bytes: &[u8]) -> Result<(Delta<'_>, usize), Fault> {
    if bytes.len() > MAX_DELTA { return Err(LIMIT); }
    let (delta, written) = Delta::accept(bytes)?;
    if written > MAX_DELTA { return Err(LIMIT); }
    Ok((delta, written))
}

/// Moves the edits after a checkpoint into one block, in the transaction of the next checkpoint.
pub(super) async fn compact(db: &mut PgConnection, tenant: &str, id: Uuid, checkpoint: i64,
    revision: i64) -> Result<(),Fault>
{
    sqlx::query("SELECT archive_workbook_edits($1,$2,$3,$4)").bind(tenant).bind(id).bind(checkpoint).bind(revision).execute(db).await?;
    Ok(())
}

/// The text of a snapshot and of the edits after it.
pub(super) struct Stored { snapshot: Vec<u8>, edits: Vec<Vec<u8>> }

impl Stored {
    pub(super) async fn load(db: &mut PgConnection, tenant: &str, id: Uuid, base: i64, revision: i64, snapshot: String)
        -> Result<Self,Fault>
    {
        if revision-base > CHECKPOINT_INTERVAL || revision<base { return Err(UNAVAILABLE); }
        let snapshot = json::compact(snapshot.into_bytes());
        if base == revision { return Ok(Self {snapshot,edits:Vec::new()}); }
        let entries: Vec<(i64,String)> = sqlx::query_as(
            "SELECT revision,delta::text FROM workbook_edit_range($1,$2,$3,$4) ORDER BY revision",
        ).bind(tenant).bind(id).bind(base).bind(revision).fetch_all(db).await?;
        if entries.len() as i64 != revision-base
            || entries.iter().enumerate().any(|(offset,(number,_))| *number != base+offset as i64+1) { return Err(UNAVAILABLE); }
        Ok(Self {snapshot,edits:entries.into_iter().map(|(_,delta)| json::compact(delta.into_bytes())).collect()})
    }

    pub(super) fn book(&self) -> Result<Book<'_>,Fault> {
        let mut book = Book::stored(&self.snapshot).ok_or(UNAVAILABLE)?;
        for delta in &self.edits {
            book.apply(Delta::stored(delta).ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
        }
        Ok(book)
    }

    /// The whole workbook as text. A snapshot without later edits is not read at all.
    pub(super) fn text(self) -> Result<String,Fault> {
        if self.edits.is_empty() { return String::from_utf8(self.snapshot).map_err(|_| UNAVAILABLE); }
        self.book()?.text()
    }

    /// The size of the edits after the snapshot.
    pub(super) fn pending(&self) -> usize { self.edits.iter().map(Vec::len).sum() }
}
