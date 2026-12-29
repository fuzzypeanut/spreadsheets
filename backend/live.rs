use super::*;
use json::{ANSWERS, Permit};
use sqlx::PgConnection;

// One edit is at most 2 MiB. A reply stays under the 4 MiB the workbook route also keeps.
const MAX_REPLY: usize = 4 * 1024 * 1024 - 64 * 1024;
const MAX_JOINED: i64 = 8;

#[derive(Deserialize,Serialize)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
struct Position {sheet_id:String,row:u32,col:u32,r2:u32,c2:u32}

pub(super) async fn sync(app:&App,who:&Claims,id:Uuid,since:Option<i64>,presence:Option<&[u8]>) -> Result<Response,Fault> {
    let tenant=&who.organization_id;
    let groups=sharing::decide(app,who,id).await?;
    let mut tx=app.db.begin().await?;
    let revision:i64=sqlx::query_scalar(
        "SELECT revision FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE",
    ).bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=sharing::role(&mut tx,who,id,&groups).await?;
    if let Some(raw)=presence {
        if raw.len()>1024 { return Err(INVALID); }
        let selection:Position=serde_json::from_slice(raw).map_err(|_| INVALID)?;
        if selection.sheet_id.is_empty() || selection.sheet_id.len()>128 ||
            selection.sheet_id.chars().any(|c| !c.is_ascii_alphanumeric() && c!='_' && c!='-') ||
            selection.row>=1_048_576 || selection.r2>=1_048_576 || selection.col>=16_384 || selection.c2>=16_384 {
            return Err(INVALID);
        }
        sqlx::query("DELETE FROM workbook_presence WHERE organization=$1 AND workbook_id=$2 AND expires_at<=now()")
            .bind(tenant).bind(id).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO workbook_presence (organization,workbook_id,actor,selection,expires_at)
            VALUES ($1,$2,$3,$4,now()+interval '4 seconds')
            ON CONFLICT (organization,workbook_id,actor)
            DO UPDATE SET selection=excluded.selection,expires_at=excluded.expires_at")
            .bind(tenant).bind(id).bind(who.sub).bind(json!(selection)).execute(&mut *tx).await?;
    }
    let peers:Vec<Value>=sqlx::query_scalar("SELECT jsonb_build_object('actor',actor,'selection',selection)
        FROM workbook_presence WHERE organization=$1 AND workbook_id=$2 AND actor<>$3 AND expires_at>now()
        ORDER BY actor LIMIT 32").bind(tenant).bind(id).bind(who.sub).fetch_all(&mut *tx).await?;
    let since=since.unwrap_or(revision);
    if since<1 || since>revision { return Err(INVALID); }
    let edits=if since==revision { None }
        else if reading::earlier(&role) { changes(&mut tx,who,id,since,revision).await? }
        else { current(&mut tx,who,id,since,revision).await? };
    tx.commit().await?;
    let reset=since<revision && edits.is_none();
    let mut answer=json!({"revision":revision,"role":role,"peers":peers,"reset":reset});
    let Some((edits,memory))=edits else {
        answer["edits"]=json!([]);
        return Ok(Json(answer).into_response());
    };
    let answer=answer.to_string();
    let parts=[format!("{},\"edits\":[",answer.trim_end_matches('}')),edits,"]}".into()];
    Ok(([(header::CONTENT_TYPE,"application/json")],json::answer(parts,memory)).into_response())
}

/// The text of the edits and the memory that is reserved for it.
type Edits=(String,Permit);

/// The leading edits that fit in one reply, never fewer than one. The caller asks again for the rest. Nothing when the
/// workbook must be read again.
async fn changes(db:&mut PgConnection,who:&Claims,id:Uuid,since:i64,revision:i64) -> Result<Option<Edits>,Fault> {
    let end=revision.min(since+3);
    let Some(sizes)=range(db,who,id,since,end).await? else { return Ok(None); };
    let (count,size)=bounded(&sizes,MAX_REPLY);
    let memory=ANSWERS.reserve_now(Some(who.sub),size*3+4096).await?;
    let edits:String=sqlx::query_scalar("SELECT string_agg(format('{\"revision\":%s,\"actor\":\"%s\",\"delta\":%s}',revision,actor,delta),',' ORDER BY revision)
        FROM workbook_edit_range($1,$2,$3,$4)")
        .bind(&who.organization_id).bind(id).bind(since).bind(since+count as i64).fetch_one(db).await?;
    Ok(Some((edits,memory)))
}

/// What a viewer or commenter needs: one edit with the present content of every cell that changed. Content that a later
/// edit replaced is not in it. When the range is long or changes more than cells, the workbook is read again instead.
async fn current(db:&mut PgConnection,who:&Claims,id:Uuid,since:i64,revision:i64) -> Result<Option<Edits>,Fault> {
    if revision-since>MAX_JOINED { return Ok(None); }
    let Some(sizes)=range(db,who,id,since,revision).await? else { return Ok(None); };
    let size=sizes.iter().sum::<usize>();
    if size>MAX_REPLY { return Ok(None); }
    let mut memory=ANSWERS.reserve_now(Some(who.sub),reading::memory(size)).await?;
    let edits:Vec<(Uuid,String)>=sqlx::query_as("SELECT actor,delta::text FROM workbook_edit_range($1,$2,$3,$4) ORDER BY revision")
        .bind(&who.organization_id).bind(id).bind(since).bind(revision).fetch_all(db).await?;
    let actor=edits.last().ok_or(UNAVAILABLE)?.0;
    let Some(delta)=book::join(edits.iter().map(|(_,delta)| book::Delta::stored(delta.as_bytes()))) else { return Ok(None); };
    let edit=format!("{{\"revision\":{revision},\"actor\":\"{actor}\",\"delta\":{delta}}}");
    drop((edits,delta));
    memory.keep(edit.len()+4096);
    Ok(Some((edit,memory)))
}

/// The size of every edit after `since` up to `end`, or nothing when a saved or restored snapshot is among them.
async fn range(db:&mut PgConnection,who:&Claims,id:Uuid,since:i64,end:i64) -> Result<Option<Vec<usize>>,Fault> {
    let edits:Vec<(i64,i32)>=sqlx::query_as(
        "SELECT revision,octet_length(delta::text) FROM workbook_edit_range($1,$2,$3,$4) ORDER BY revision",
    ).bind(&who.organization_id).bind(id).bind(since).bind(end).fetch_all(db).await?;
    let complete=edits.len() as i64==end-since &&
        edits.iter().enumerate().all(|(offset,(number,_))| *number==since+1+offset as i64);
    Ok(complete.then(|| edits.into_iter().map(|(_,size)| size as usize).collect()))
}

/// The number and size of the leading edits that fit, at least one.
fn bounded(sizes:&[usize],limit:usize) -> (usize,usize) {
    let mut total=sizes.first().copied().unwrap_or_default();
    let mut count=sizes.len().min(1);
    for size in sizes.iter().skip(1) {
        if total+size>limit { break; }
        total+=size;
        count+=1;
    }
    (count,total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_is_bounded_and_always_advances() {
        assert_eq!(bounded(&[10,10,10],30),(3,30));
        assert_eq!(bounded(&[10,10,10],29),(2,20));
        assert_eq!(bounded(&[10,10,10],1),(1,10));
        assert_eq!(bounded(&[],1),(0,0));
    }
}
