use super::*;
use book::Book;
use fp_office_provider as office;
use sqlx::{Postgres, Transaction};

impl From<Fault> for office::Fault {
    fn from(error: Fault) -> Self {
        match error.0 {
            StatusCode::NOT_FOUND => office::MISSING,
            _ => Self(error.0,error.1,error.2),
        }
    }
}

impl office::Member for Claims {
    fn organization(&self) -> &str { &self.organization_id }
    fn id(&self) -> Uuid { self.sub }
}

/// The provider keeps up to three copies of a file (8 MiB), or of a coded part of it, beside what this application takes
/// for the content.
const TRANSFER: usize = 24 * 1024 * 1024;

/// Reserves that memory for the requests of the provider that handle a whole file or a part.
pub(super) async fn transfers(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if !["/import/complete", "/exports", "/export/chunk"].iter().any(|end| request.uri().path().ends_with(end)) {
        return next.run(request).await;
    }
    match json::ANSWERS.reserve(None, TRANSFER).await {
        Ok(memory) => next.run(request).await.map(|body| json::hold(body, memory)),
        Err(reason) => Fault::from(reason).into_response(),
    }
}

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "spreadsheet";
    const OPEN: &'static str = "/workbook";
    const MIME: &'static str = "application/json";
    const EXTENSION: &'static str = ".json";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        Ok(books::office_listing(self,who,query,after,count).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let row: (String,chrono::DateTime<chrono::Utc>) = sqlx::query_as(
            "SELECT title,updated_at FROM workbook WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = sharing::access(self,tx,who,id).await?;
        Ok(office::Resource{id,title:row.0,updated_at:row.1,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        // At most two transfers run at once, so the others still get a database connection while this one waits.
        let room = reading::room(who,source.map_or(4096,<[u8]>::len)).await?;
        let _turn = room.turn(0).await?;
        let empty = if source.is_some() { String::new() } else {
            json!({"format":"fuzzypeanut-sheets","version":1,"title":title,"names":[],"sheets":[{
                "id":format!("s_{}",Uuid::new_v4().simple()),"name":"Sheet1","cells":[],"meta":{
                    "merges":[],"condFormats":[],"validations":[],"charts":[],"filter":null,
                    "comments":[],"frozen":{"rows":0,"cols":0},"tabColor":null,"gridlines":true,
                    "dims":{"rows":1000,"cols":26},"rowSizes":[],"colSizes":[],"hiddenRows":[],"hiddenCols":[]
                }
            }]}).to_string()
        };
        let (mut book, action) = match source {
            Some(bytes) => (Book::accept(bytes).map_err(|_| office::FAILED)?,"import"),
            None => (Book::accept(empty.as_bytes())?,"create"),
        };
        book.title = Some(title.to_owned());
        let (content, preview) = (book.text()?,book.preview());
        drop(book);
        let id = Uuid::new_v4();
        books::insert_workbook(tx,who,id,title,content,&preview).await?;
        books::record(tx,who,Uuid::new_v4(),id,&Sha256::digest(source.unwrap_or(title.as_bytes())),action,
            &json!({"id":id,"revision":1})).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let has_discussions: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT FROM workbook_thread WHERE organization=$1 AND workbook_id=$2)")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        if has_discussions {
            return Err(office::Fault(StatusCode::CONFLICT,"EXPORT_UNSUPPORTED",
                "The native workbook file cannot carry shared discussions. The original workbook remains available."));
        }
        let _room = reading::room(who,reading::size(tx,who,resource.id,None).await?).await?;
        let data = books::present(tx,&who.organization_id,resource.id).await?.text()?.into_bytes();
        books::record(tx,who,Uuid::new_v4(),resource.id,&Sha256::digest(&data),"export",&json!({"id":resource.id})).await?;
        Ok(data)
    }
}
