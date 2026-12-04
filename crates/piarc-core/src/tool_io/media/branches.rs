//! Resolve visibility from the existing Pi branch projection. A fork may inherit bytes, never work.
use super::*;
use crate::{Result as CoreResult, error::Error};
use piarc_protocol::{
    history::{HistoryParams, SessionHistory},
    session::SessionId,
};
use std::collections::HashSet;
use std::path::Path;

impl ToolIo {
    pub(crate) async fn hide_branch_media(&self, session: &str) -> CoreResult<()> {
        let Some(services) = &self.policy else {
            return Ok(());
        };
        let id = session.to_owned();
        services
            .storage
            .run(move |s| s.hide_session_media(&id))
            .await??;
        Ok(())
    }

    pub(crate) async fn reconcile_branch_media(
        &self,
        source: &str,
        target: &str,
        cwd: &Path,
        host: &piarc_host::HostSupervisor,
    ) -> CoreResult<()> {
        let Some(services) = &self.policy else {
            return Ok(());
        };
        let id = source.to_owned();
        let jobs = services
            .storage
            .run(move |s| s.media_jobs_of(&id))
            .await??;
        if jobs.is_empty() {
            return Ok(());
        }
        let visible = visible_calls(&jobs, target, cwd, host).await?;
        for mut job in jobs {
            if !visible.contains(&(
                job.turn.clone(),
                job.state["sourceCall"]
                    .as_str()
                    .unwrap_or(&job.call)
                    .to_owned(),
            )) {
                continue;
            }
            if source == target {
                services
                    .storage
                    .run(move |s| s.reveal_media_job(&job.id))
                    .await??;
            } else if job.state["phase"] == "completed" {
                let Some(hash) = job.state["artifact"]["hash"]
                    .as_str()
                    .filter(|s| is_hash(s))
                else {
                    continue;
                };
                let dir = self.media_dir(target);
                let io_error = |e: std::io::Error| Error::feature(&disk(e));
                tokio::fs::create_dir_all(&dir).await.map_err(io_error)?;
                match tokio::fs::hard_link(self.media_dir(source).join(hash), dir.join(hash)).await
                {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(io_error(e)),
                }
                let original = job.state["sourceGeneration"]
                    .as_str()
                    .unwrap_or(&job.id)
                    .to_owned();
                job.id = crate::sessions::new_session_id()?;
                job.session = target.into();
                job.revision = 0;
                job.state["sourceGeneration"] = json!(original);
                job.state["reservedCredits"] = json!(0);
                job.state.as_object_mut().unwrap().remove("remoteId");
                services
                    .storage
                    .run(move |s| s.add_inherited_media(&job))
                    .await??;
            }
        }
        if source == target {
            let owner = target.to_owned();
            services
                .storage
                .run(move |s| s.finish_media_branch(&owner))
                .await??;
        }
        self.media_wake.notify_one();
        Ok(())
    }
}

async fn visible_calls(
    jobs: &[MediaJob],
    target: &str,
    cwd: &Path,
    host: &piarc_host::HostSupervisor,
) -> CoreResult<HashSet<(String, String)>> {
    let mut remaining: HashSet<_> = jobs
        .iter()
        .map(|j| {
            (
                j.turn.clone(),
                j.state["sourceCall"].as_str().unwrap_or(&j.call).to_owned(),
            )
        })
        .collect();
    let mut visible = HashSet::new();
    let mut start = 0;
    while !remaining.is_empty() {
        let window = host
            .call::<SessionHistory>(HistoryParams {
                session_id: SessionId(target.to_owned()),
                cwd: crate::sessions::path_text(cwd),
                start: Some(start),
                limit: 128,
            })
            .await
            .map_err(crate::sessions::host_error)?;
        for item in &window.items {
            if let Some(t) = &item.turn_id {
                if let piarc_protocol::turn::Item::UserMessage { attachments, .. } = &item.item {
                    for a in attachments {
                        let key = (t.0.clone(), format!("att-{}", a.blob.sha256));
                        if remaining.remove(&key) {
                            visible.insert(key);
                        }
                    }
                }
                let key = (t.0.clone(), item.item.item_id().0.clone());
                if remaining.remove(&key) {
                    visible.insert(key);
                }
            }
        }
        start = window.start + window.items.len() as u64;
        if start >= window.total || window.items.is_empty() {
            break;
        }
    }
    Ok(visible)
}
