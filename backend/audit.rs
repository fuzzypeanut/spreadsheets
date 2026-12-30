use anyhow::{Context, Result, anyhow};
use axum::http::Method;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use fuzzypeanut_sdk::{Client, Error};
use ring::signature::Ed25519KeyPair;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::time::{Duration, Instant};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Config {
    origin: String,
    issuer: String,
    key: String,
}

pub(crate) struct Delivery {
    client: Client,
    issuer: String,
    signer: Ed25519KeyPair,
    organization: String,
}

#[derive(sqlx::FromRow)]
struct Change {
    audit_id: Uuid,
    actor: Uuid,
    request_id: Uuid,
    workbook_id: Uuid,
    operation: String,
    changed_at: DateTime<Utc>,
}

impl Delivery {
    pub(crate) fn new(config: Config, organization: String, ca: &[u8]) -> Result<Self> {
        let client = Client::new(&config.origin, ca)
            .map_err(|_| anyhow!("invalid Audit origin or trust root"))?;
        let key = URL_SAFE_NO_PAD
            .decode(config.key)
            .context("invalid Audit key encoding")?;
        let signer = Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key)
            .map_err(|_| anyhow!("invalid Audit key"))?;
        Ok(Self {
            client,
            issuer: config.issuer,
            signer,
            organization,
        })
    }

    pub(crate) async fn run(self, db: PgPool) {
        // Audit will not take these in this form. They are tried again each hour, and stay undelivered in the database.
        let (mut refused, mut since) = (Vec::new(), Instant::now());
        loop {
            if since.elapsed() > Duration::from_secs(3600) { (refused, since) = (Vec::new(), Instant::now()); }
            match self.deliver_batch(&db, &mut refused).await {
                Ok(16) => continue,
                Ok(_) => tokio::time::sleep(Duration::from_secs(1)).await,
                Err(error) => {
                    eprintln!("Spreadsheets audit delivery pending: {error}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    }

    async fn deliver_batch(&self, db: &PgPool, refused: &mut Vec<Uuid>) -> Result<usize> {
        let changes: Vec<Change> = sqlx::query_as(
            "SELECT audit_id, actor, request_id, workbook_id, action AS operation, occurred_at AS changed_at
             FROM workbook_mutation WHERE organization = $1 AND audit_delivered_at IS NULL AND audit_id <> ALL($2)
             ORDER BY occurred_at, audit_id LIMIT 16",
        )
        .bind(&self.organization)
        .bind(&*refused)
        .fetch_all(db)
        .await?;
        for change in &changes {
            match self.send(change).await {
                Ok(()) => {}
                // One such record must not hold back the later ones.
                Err(Error::Api { status: status @ (400 | 409 | 413 | 422), .. }) => {
                    eprintln!("Spreadsheets audit: platform Audit refused record {} with HTTP {status}", change.audit_id);
                    refused.push(change.audit_id);
                    continue;
                }
                Err(Error::Api { status, .. }) => return Err(anyhow!("platform Audit returned HTTP {status}")),
                Err(_) => return Err(anyhow!("platform Audit request failed")),
            }
            sqlx::query("UPDATE workbook_mutation SET audit_delivered_at = now()
                         WHERE organization = $1 AND audit_id = $2 AND audit_delivered_at IS NULL")
                .bind(&self.organization).bind(change.audit_id).execute(db).await?;
        }
        Ok(changes.len())
    }

    async fn send(&self, change: &Change) -> Result<(), Error> {
        let action = format!("org.fuzzypeanut.spreadsheets.workbook.{}", change.operation);
        let now = Utc::now().timestamp();
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","typ":"JWT"}"#);
        let claims = json!({
            "iss": self.issuer, "aud": "fp.audit", "sub": change.actor,
            "iat": now, "nbf": now, "exp": now + 5, "jti": Uuid::new_v4(),
            "scope": "audit:write", "organization_id": self.organization,
            "action": action, "target": change.workbook_id, "event_id": change.audit_id
        });
        let message = format!(
            "{header}.{}",
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let proof = format!(
            "{message}.{}",
            URL_SAFE_NO_PAD.encode(self.signer.sign(message.as_bytes()))
        );
        let event = json!({
            "id": change.audit_id, "organizationId": self.organization, "actorId": change.actor,
            "action": action, "outcome": if change.operation == "content-refused" { "denied" } else { "success" }, "target": change.workbook_id,
            "occurredAt": change.changed_at, "requestId": change.request_id
        });
        self.client
            .request::<Value>(
                Method::POST,
                "/api/v1/audit/records",
                &proof,
                Some(&event),
                None,
            )
            .await?;
        Ok(())
    }
}
