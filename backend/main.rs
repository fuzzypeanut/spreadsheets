mod settings;
mod audit;
mod book;
mod books;
mod comments;
mod content;
mod edits;
mod live;
mod imports;
mod json;
mod office;
mod reading;
mod sharing;
mod validation;

use std::{fs, net::SocketAddr, path::Path, sync::Arc};
use anyhow::{Result, ensure};
use axum::{Json, Router, body::Bytes, extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, Method, StatusCode, header}, response::{IntoResponse, Response}, routing::any};
use axum_server::tls_rustls::RustlsConfig;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use fuzzypeanut_sdk::{Client, ResourceReference};
use ring::signature::Ed25519KeyPair;
use rustls::{RootCertStore, ServerConfig, pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    server::WebPkiClientVerifier};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::{PgPoolOptions, PgConnectOptions, PgSslMode}};
use uuid::Uuid;

const PLUGIN: &str = "org.fuzzypeanut.spreadsheets";
const ACTION: &str = "org.fuzzypeanut.spreadsheets.personal";
const PATH: &str = "/api/v1/plugins/org.fuzzypeanut.spreadsheets/workbooks";
const BUNDLE: &str = "/run/fp/workload";
const MAX_CONTENT: usize = 24 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    database_url: String,
    authorization_origin: String,
    workload_identity: String,
    audit: audit::Config,
    draft_key: Option<String>,
    organization: String,
    /// Where a workload finds the calls between applications. The platform writes it for everyone who offers or uses content.
    /// Here only the page uses them, through the Shell.
    #[serde(rename = "services")]
    _services: Option<serde::de::IgnoredAny>,
}
struct App {
    db: PgPool,
    authorization: Client,
    principal: String,
    organization: String,
    readiness: Ed25519KeyPair,
    draft_key: ring::hmac::Key,
}

#[derive(Deserialize)]
struct Claims {
    #[serde(skip)]
    delegation: String,
    sub: Uuid,
    organization_id: String,
    device_protocol: Option<String>,
    device_books: Option<Vec<String>>,
}

#[derive(Clone, Copy)]
struct Fault(StatusCode, &'static str, &'static str);
const INVALID: Fault = Fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST", "Check the workbook or request details.");
const UNAUTHORIZED: Fault = Fault(StatusCode::UNAUTHORIZED, "AUTHENTICATION_REQUIRED", "Sign in to access Spreadsheets.");
const DENIED: Fault = Fault(StatusCode::FORBIDDEN, "ACCESS_DENIED", "Spreadsheets access was denied.");
const MISSING: Fault = Fault(StatusCode::NOT_FOUND, "WORKBOOK_NOT_FOUND", "This workbook could not be found.");
const UNAVAILABLE: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "SPREADSHEETS_UNAVAILABLE", "Spreadsheets is temporarily unavailable.");
const STALE: Fault = Fault(StatusCode::PRECONDITION_FAILED, "STALE_WORKBOOK", "Reload this workbook before making changes.");
const REVISION: Fault = Fault(StatusCode::PRECONDITION_REQUIRED, "REVISION_REQUIRED", "The document revision is required.");
const FULL: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "STORAGE_LIMIT", "The space for your workbooks is full.");
const REPLAY: Fault = Fault(StatusCode::CONFLICT, "REQUEST_CONFLICT", "This request identifier was already used.");

const LIMIT: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "WORKBOOK_LIMIT", "This workbook exceeds the current storage limit.");
const DENSE: Fault = Fault(StatusCode::PAYLOAD_TOO_LARGE, "WORKBOOK_DENSE", "This workbook has too many cells with formats or other details to be stored. Remove some, or divide it into several workbooks.");

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"code":self.1,"message":self.2,"requestId":Uuid::new_v4()}))).into_response()
    }
}
impl From<json::Unavailable> for Fault {
    fn from(reason: json::Unavailable) -> Self {
        if reason == json::Unavailable::Busy { eprintln!("Spreadsheets: a request was refused, because others use the memory for large contents"); }
        match reason { json::Unavailable::Busy => UNAVAILABLE, json::Unavailable::TooLarge => LIMIT }
    }
}
impl From<sqlx::Error> for Fault {
    fn from(error: sqlx::Error) -> Self {
        // The text of a database error can contain what a member wrote. Its code says enough.
        match error.as_database_error() {
            Some(refused) => eprintln!("Spreadsheets: PostgreSQL refused a statement with code {}", refused.code().unwrap_or_default()),
            None => eprintln!("Spreadsheets: the database is unavailable: {error}"),
        }
        UNAVAILABLE
    }
}

async fn actor(app: &App, headers: &HeaderMap) -> Result<Claims, Fault> {
    let who = checked_actor(app,headers).await?;
    if who.device_protocol.is_some() || who.device_books.is_some() {return Err(UNAUTHORIZED)}
    Ok(who)
}

fn unverified_claims(app: &App, headers: &HeaderMap) -> Result<Claims, Fault> {
    let mut auth = headers.get_all(header::AUTHORIZATION).iter();
    let token = auth.next().and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer ")).filter(|value| value.len() <= 4096)
        .ok_or(UNAUTHORIZED)?;
    if auth.next().is_some() || headers.contains_key(header::COOKIE) {
        return Err(UNAUTHORIZED);
    }
    let (_, claims) = token.split_once('.').and_then(|(first, tail)| tail.split_once('.').map(|(claims, _)| (first, claims)))
        .ok_or(UNAUTHORIZED)?;
    let bytes = URL_SAFE_NO_PAD.decode(claims).map_err(|_| UNAUTHORIZED)?;
    let mut claims: Claims = serde_json::from_slice(&bytes).map_err(|_| UNAUTHORIZED)?;
    if app.organization != claims.organization_id {
        return Err(DENIED);
    }
    claims.delegation = token.to_owned();
    Ok(claims)
}

async fn checked_actor(app: &App, headers: &HeaderMap) -> Result<Claims, Fault> {
    let claims = unverified_claims(app, headers)?;
    let token = &claims.delegation;
    let resource = ResourceReference {
        organization_id: claims.organization_id.clone(),
        owner: PLUGIN.into(),
        resource_type: "platform.route".into(),
        id: "personal".into(),
        capability_version: "1.0.0".into(),
    };
    // The Authorization authority validates the signature and exact claims of this same proof.
    match app.authorization.authorization(ACTION, &resource, token).await {
        Ok(true) => Ok(claims),
        // 401 is about the proof and not about the member: it was too old, or Authorization does not follow its key or clock yet.
        Ok(false) | Err(fuzzypeanut_sdk::Error::Api { status: 403, .. }) => Err(DENIED),
        Err(_) => Err(UNAVAILABLE),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge { challenge: Uuid }

async fn health(State(app): State<Arc<App>>) -> Result<StatusCode, Fault> {
    sqlx::query("SELECT id FROM workbook LIMIT 0").execute(&app.db).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn readiness(State(app): State<Arc<App>>, Json(challenge): Json<Challenge>) -> Result<Json<Value>, Fault> {
    health(State(app.clone())).await?;
    let now = chrono::Utc::now().timestamp();
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&json!({
        "iss":app.principal,"sub":app.principal,"aud":"fp.identity","iat":now,"nbf":now,
        "exp":now+5,"jti":challenge.challenge,"scope":"identity:workload-readiness"
    })).map_err(|_| UNAVAILABLE)?);
    let message = format!("{header}.{claims}");
    let signature = URL_SAFE_NO_PAD.encode(app.readiness.sign(message.as_bytes()));
    Ok(Json(json!({"proof":format!("{message}.{signature}")})))
}

/// The master key of local recovery drafts: the provisioned one, otherwise the one this installation's database holds.
async fn draft_key(db: &PgPool, provisioned: Option<String>) -> Result<ring::hmac::Key> {
    let secret: Vec<u8> = match provisioned {
        Some(encoded) => URL_SAFE_NO_PAD.decode(encoded)?,
        None => sqlx::query_scalar("SELECT secret FROM draft_key").fetch_one(db).await?,
    };
    ensure!(secret.len() == 32, "invalid draft protection key");
    Ok(ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &secret))
}

/// Prepares a connection for its next user when it comes back to the pool, also from a request that gave up at a time
/// limit or because its client went away. It covers two faults of sqlx 0.8.6, which 0.9.1 repairs, and a habit:
/// - A statement that fails after its request gave up leaves its error on the connection. sqlx then closes the
///   connection, which over TLS waits for PostgreSQL to say more and may never end, and the pool counts it as taken for
///   good. When every connection is lost, nothing is answered until a restart (issue 4449). So the error is read here.
/// - A `begin` that is given up leaves its transaction open. The next statement without a transaction of its own runs in
///   it, is answered as done and is never committed (issue 4393). So any open transaction is ended here. The pair does
///   nothing on a sound connection; `ROLLBACK` alone would put a warning into PostgreSQL's log each time. In a failed
///   transaction `BEGIN` is refused, and then only `ROLLBACK` helps.
/// - A connection keeps its buffers at the size of the largest content it has carried. So they shrink here; the last one
///   goes with the ping that the pool sends next.
async fn tidy(connection: &mut sqlx::PgConnection) -> std::result::Result<bool, sqlx::Error> {
    use sqlx::{Connection, Executor};
    let mut result = connection.execute("BEGIN; ROLLBACK").await;
    for _ in 0..3 {
        if !matches!(result, Err(sqlx::Error::Database(_))) { break; }
        result = connection.execute("ROLLBACK").await;
    }
    result?;
    connection.shrink_buffers();
    Ok(true)
}

/// Every request ends, also when the database or its connection never answers. It is longer than the wait for a lock and the
/// arrival of a large body on a slow line. Repeating a change is safe, because its request ID is applied once.
const REQUEST: std::time::Duration = std::time::Duration::from_secs(60);

async fn limited(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    tokio::time::timeout(REQUEST, next.run(request)).await.unwrap_or_else(|_| {
        eprintln!("Spreadsheets: a request was ended after {} seconds", REQUEST.as_secs());
        UNAVAILABLE.into_response()
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    rustls::crypto::ring::default_provider().install_default().map_err(|_| anyhow::anyhow!("TLS provider unavailable"))?;
    if std::env::args().nth(1).as_deref() == Some("migrate") {
        let path = std::env::var("FP_DATABASE_URL_FILE")?;
        let options = fs::read_to_string(path)?.trim().parse::<PgConnectOptions>()?.ssl_mode(PgSslMode::VerifyFull);
        let db = PgPoolOptions::new().max_connections(2).connect_with(options).await?;
        sqlx::migrate!().run(&db).await?;
        return Ok(());
    }
    let bundle = Path::new(BUNDLE);
    let config: Config = serde_json::from_slice(&fs::read(bundle.join("application.json"))?)?;
    let ca_path = bundle.join("gateway-ca.crt");
    let options = config.database_url.parse::<PgConnectOptions>()?.ssl_mode(PgSslMode::VerifyFull).ssl_root_cert(&ca_path)
        // The largest contents take a few seconds. A request that waits longer for a lock is refused for now.
        .options([("statement_timeout", "60000"), ("lock_timeout", "10000")]);
    let db = PgPoolOptions::new().max_connections(8).after_release(|connection, _| Box::pin(tidy(connection))).connect_with(options).await?;
    let authorization = Client::new(&config.authorization_origin, &fs::read(&ca_path)?)
        .map_err(|_| anyhow::anyhow!("invalid Authorization configuration"))?;
    ensure!(config.workload_identity.starts_with("fp.workload."), "invalid workload identity");
    let readiness_key = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&fs::read(bundle.join("readiness.pk8"))?)
        .map_err(|_| anyhow::anyhow!("invalid readiness key"))?;
    let delivery = audit::Delivery::new(config.audit, config.organization.clone(), &fs::read(&ca_path)?)?;
    tokio::spawn(delivery.run(db.clone()));
    let mut roots = RootCertStore::empty();
    for cert in CertificateDer::pem_file_iter(ca_path)? { roots.add(cert?)?; }
    let client = WebPkiClientVerifier::builder(Arc::new(roots)).build()?;
    let certs = CertificateDer::pem_file_iter(bundle.join("tls.crt"))?.collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(bundle.join("tls.key"))?;
    let tls = ServerConfig::builder().with_client_cert_verifier(client).with_single_cert(certs, key)?;
    let draft_key = draft_key(&db, config.draft_key).await?;
    tokio::spawn(fp_office_provider::expire_transfers(db.clone()));
    tokio::spawn(reading::expire(db.clone()));
    let app = Router::new()
        .merge(fp_office_provider::router::<App>().layer(axum::middleware::from_fn(office::transfers)))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/workbooks/{id}/recipients",
            axum::routing::post(sharing::search).layer(DefaultBodyLimit::max(4096)))
        .route(PATH, any(books::workbooks))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/workbooks/{id}/content",
            axum::routing::get(content::list).post(content::add).put(content::change).layer(DefaultBodyLimit::max(content::MAX_BODY)))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/source", axum::routing::post(content::source).layer(DefaultBodyLimit::max(4096)))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/read", axum::routing::post(content::read).layer(DefaultBodyLimit::max(4096)))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/settings/{level}", axum::routing::get(settings::get).put(settings::put).layer(DefaultBodyLimit::max(16384)))
        .route("/api/v1/plugins/org.fuzzypeanut.spreadsheets/settings/diagnosis/{member}", axum::routing::get(settings::diagnose).layer(DefaultBodyLimit::max(1024)))
        .route("/health", axum::routing::get(health))
        .route("/.well-known/fp/readiness", axum::routing::post(readiness))
        .layer(DefaultBodyLimit::max(MAX_CONTENT + 4096))
        .layer(axum::middleware::from_fn(|request, next| json::admit(MAX_CONTENT + 4096, request, next,
            |reason| Fault::from(reason).into_response())))
        .layer(axum::middleware::from_fn(limited))
        .with_state(Arc::new(App { db, authorization, principal: config.workload_identity, readiness: readiness_key, organization: config.organization, draft_key }));
    axum_server::bind_rustls(SocketAddr::from(([0,0,0,0],8080)), RustlsConfig::from_config(Arc::new(tls)))
        .serve(app.into_make_service()).await?;
    Ok(())
}
