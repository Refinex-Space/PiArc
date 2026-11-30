//! Non-secret resource metadata and the immutable credential-generation journal (ADR-0119).
use rusqlite::{Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use crate::environments::{EnvironmentOwner, active_owner};
use crate::{Error, Result, Store};

/// Core supplies its live directory fingerprint; the trusted form supplies reviewed revisions.
pub struct ResourceScope<'a> {
    pub path: &'a str,
    pub identity: &'a str,
    pub owner: &'a EnvironmentOwner,
    pub environment: &'a str,
    pub revision: i64,
}

/// Metadata already validated for this resource kind by Core. Config contains no secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourceFields {
    pub name: String,
    pub alias: String,
    pub description: String,
    pub enabled: bool,
    pub agent_access: bool,
}

/// SQLite record, deliberately without Serialize: Core controls every projection to a client.
pub struct Resource {
    pub id: String,
    pub environment: String,
    pub kind: String,
    pub fields: ResourceFields,
    pub config: String,
    pub revision: i64,
    pub secret_id: Option<String>,
    pub last_check: Option<String>,
    pub checked_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// All four components must match before a generation can be attached.
#[derive(Debug, Clone)]
pub struct SecretGeneration {
    pub id: String,
    pub workspace: String,
    pub environment: String,
    pub resource: String,
}

fn storage(source: rusqlite::Error) -> Error {
    Error::Sqlite {
        context: "cannot access environment resource metadata",
        source,
    }
}

fn valid(conn: &rusqlite::Connection, scope: &ResourceScope<'_>) -> rusqlite::Result<bool> {
    if active_owner(conn, scope.path, scope.identity)?.as_ref() != Some(scope.owner) {
        return Ok(false);
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM environments WHERE workspace_id=?1 AND id=?2 AND revision=?3)",
        params![scope.owner.id, scope.environment, scope.revision],
        |r| r.get(0),
    )
}

fn read_resource(r: &Row<'_>) -> rusqlite::Result<Resource> {
    Ok(Resource {
        id: r.get("id")?,
        environment: r.get("environment_id")?,
        kind: r.get("kind")?,
        fields: ResourceFields {
            name: r.get("name")?,
            alias: r.get("alias")?,
            description: r.get("description")?,
            enabled: r.get("enabled")?,
            agent_access: r.get("agent_access")?,
        },
        config: r.get("config")?,
        revision: r.get("revision")?,
        secret_id: r.get("secret_id")?,
        last_check: r.get("last_check")?,
        checked_at: r.get("checked_at")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

impl Store {
    /// Lists only the resources of the verified environment. None is a stale binding.
    ///
    /// # Errors
    /// SQLite failed to read the catalog.
    pub fn resources(&self, scope: &ResourceScope<'_>) -> Result<Option<Vec<Resource>>> {
        let tx = self.conn.unchecked_transaction().map_err(storage)?;
        if !valid(&tx, scope).map_err(storage)? {
            return Ok(None);
        }
        let mut q=tx.prepare("SELECT * FROM environment_resources WHERE environment_id=?1 ORDER BY alias COLLATE NOCASE,id").map_err(storage)?;
        let rows = q
            .query_map([scope.environment], read_resource)
            .map_err(storage)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(storage)?;
        Ok(Some(rows))
    }

    /// Insert or replace typed metadata. Changing the connection configuration drops its
    /// credential reference and Agent grant; the former generation is reclaimed separately.
    ///
    /// # Errors
    /// SQLite failed to persist the change.
    pub fn save_resource(
        &mut self,
        scope: &ResourceScope<'_>,
        r: &Resource,
        expected: Option<i64>,
        same_target: bool,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(storage)?;
        if !valid(&tx, scope).map_err(storage)? {
            return Ok(false);
        }
        let conflict:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM environment_resources WHERE environment_id=?1 AND id<>?2 AND
            (name=?3 COLLATE NOCASE OR alias=?4 COLLATE NOCASE))",params![scope.environment,r.id,r.fields.name,r.fields.alias],|row|row.get(0)).map_err(storage)?;
        if conflict {
            return Ok(false);
        }
        let values = params![
            r.id,
            scope.environment,
            r.fields.name,
            r.fields.alias,
            r.fields.description,
            r.kind,
            r.fields.enabled,
            r.fields.agent_access,
            r.config,
            r.updated_at,
            expected,
            same_target
        ];
        let sql = if expected.is_some() {
            "UPDATE environment_resources SET name=?3,alias=?4,description=?5,enabled=?7,
             agent_access=CASE WHEN ?12 THEN ?8 ELSE 0 END,secret_id=CASE WHEN ?12 THEN secret_id ELSE NULL END,
             last_check=CASE WHEN ?12 THEN last_check ELSE NULL END,checked_at=CASE WHEN ?12 THEN checked_at ELSE NULL END,
             config=?9,updated_at=?10,revision=revision+1 WHERE id=?1 AND environment_id=?2 AND kind=?6 AND revision=?11"
        } else {
            "INSERT INTO environment_resources(id,environment_id,name,alias,description,kind,enabled,agent_access,config,created_at,updated_at,revision,schema_version)
             SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?10,1,1 WHERE ?11 IS NULL AND ?12 IN (0,1) AND
              (SELECT COUNT(*) FROM environment_resources WHERE environment_id=?2)<128"
        };
        let changed = tx.execute(sql, values).map_err(storage)? == 1;
        tx.commit().map_err(storage)?;
        Ok(changed)
    }

    /// Remove a resource at an exact revision, leaving its former secret for cleanup.
    ///
    /// # Errors
    /// SQLite failed to commit the removal.
    pub fn remove_resource(
        &mut self,
        s: &ResourceScope<'_>,
        id: &str,
        revision: i64,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(storage)?;
        if !valid(&tx, s).map_err(storage)? {
            return Ok(false);
        }
        let changed=tx.execute("DELETE FROM environment_resources WHERE environment_id=?1 AND id=?2 AND revision=?3",params![s.environment,id,revision]).map_err(storage)?==1;
        tx.commit().map_err(storage)?;
        Ok(changed)
    }

    /// Journal a new generation before writing the encrypted value.
    ///
    /// # Errors
    /// SQLite failed to reserve the generation.
    pub fn stage_environment_secret(&self, g: &SecretGeneration) -> Result<()> {
        self.conn.execute("INSERT INTO environment_secret_versions(id,workspace_id,environment_id,resource_id) VALUES(?1,?2,?3,?4)",
            params![g.id,g.workspace,g.environment,g.resource]).map(drop).map_err(storage)
    }

    /// Atomically promote a generation only to its intended resource. Rotation and clearing
    /// both invalidate the old review, access grant, and connection status.
    ///
    /// # Errors
    /// SQLite failed to commit the pointer.
    pub fn attach_environment_secret(
        &mut self,
        s: &ResourceScope<'_>,
        resource: &str,
        revision: i64,
        generation: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(storage)?;
        if !valid(&tx, s).map_err(storage)? {
            return Ok(false);
        }
        let changed=tx.execute("UPDATE environment_resources SET secret_id=?1,revision=revision+1,agent_access=0,updated_at=?6,last_check=NULL,checked_at=NULL
            WHERE id=?2 AND environment_id=?3 AND revision=?4 AND
            (?1 IS NULL OR EXISTS(SELECT 1 FROM environment_secret_versions WHERE id=?1 AND resource_id=?2 AND environment_id=?3 AND workspace_id=?5))",
            params![generation,resource,s.environment,revision,s.owner.id,now]).map_err(storage)?==1;
        tx.commit().map_err(storage)?;
        Ok(changed)
    }

    /// Called by the sole resource writer after restart or the end of an edit.
    ///
    /// # Errors
    /// The journal could not be read.
    pub fn unused_environment_secrets(&self) -> Result<Vec<SecretGeneration>> {
        let mut statement=self.conn.prepare("SELECT id,workspace_id,environment_id,resource_id FROM environment_secret_versions v
            WHERE NOT EXISTS(SELECT 1 FROM environment_resources r WHERE r.secret_id=v.id) ORDER BY rowid LIMIT 128").map_err(storage)?;
        statement
            .query_map([], |r| {
                Ok(SecretGeneration {
                    id: r.get(0)?,
                    workspace: r.get(1)?,
                    environment: r.get(2)?,
                    resource: r.get(3)?,
                })
            })
            .map_err(storage)?
            .collect::<rusqlite::Result<_>>()
            .map_err(storage)
    }

    /// Forget a journal row after successful deletion from the vault.
    ///
    /// # Errors
    /// SQLite failed to finish recovery.
    pub fn finish_environment_secret_cleanup(&self, id: &str) -> Result<()> {
        self.conn
            .execute(
                "DELETE FROM environment_secret_versions WHERE id=?1 AND NOT EXISTS
            (SELECT 1 FROM environment_resources WHERE secret_id=?1)",
                [id],
            )
            .map(drop)
            .map_err(storage)
    }

    /// Save only the classified outcome against the tested revision.
    ///
    /// # Errors
    /// SQLite failed to save the result.
    pub fn record_resource_check(
        &mut self,
        s: &ResourceScope<'_>,
        resource: &str,
        revision: i64,
        status: &str,
        config: Option<&str>,
        now: i64,
    ) -> Result<bool> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(storage)?;
        if !valid(&tx, s).map_err(storage)? {
            return Ok(false);
        }
        let changed=tx.execute("UPDATE environment_resources SET last_check=?1,checked_at=?2,config=coalesce(?6,config),revision=revision+(?6 IS NOT NULL) WHERE id=?3 AND environment_id=?4 AND revision=?5",
            params![status,now,resource,s.environment,revision,config]).map_err(storage)?==1;
        tx.commit().map_err(storage)?;
        Ok(changed)
    }
}
