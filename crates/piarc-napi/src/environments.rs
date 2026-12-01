//! Trusted client entry points for the environment catalog (ADR-0118).
use crate::runtime::CoreRuntime;
use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;

#[napi]
impl CoreRuntime {
    /// The environment catalog for one listed workspace.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn environment_catalog<'env>(
        &self,
        env: &'env Env,
        workspace: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.environmentCatalog", |core, done| {
            core.environment_catalog(workspace.into(), done)
        })
    }

    /// The owners available for explicit reassociation in trusted settings.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn detached_environment_owners<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.queue(
            env,
            "CoreRuntime.detachedEnvironmentOwners",
            |core, done| core.detached_environment_owners(done),
        )
    }

    /// Apply the catalog edit the main process reviewed.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn edit_environment<'env>(
        &self,
        env: &'env Env,
        workspace: String,
        input: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.editEnvironment", |core, done| {
            core.edit_environment(workspace.into(), &input, done)
        })
    }

    /// Trusted client operation for the environment settings window.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn environment_resources<'env>(
        &self,
        env: &'env Env,
        target: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.environmentResources", |core, done| {
            core.environment_resources(&target, done)
        })
    }

    /// Trusted client operation for the environment settings window.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn edit_environment_resource<'env>(
        &self,
        env: &'env Env,
        target: String,
        edit: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.editEnvironmentResource", |core, done| {
            core.edit_environment_resource(&target, &edit, done)
        })
    }

    /// Trusted client operation for the environment settings window.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn clear_resource_secret<'env>(
        &self,
        env: &'env Env,
        target: String,
        id: String,
        revision: i64,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.clearResourceSecret", |core, done| {
            core.replace_resource_secret(&target, id, revision, None, done)
        })
    }

    /// The native password field returns only to Rust. JavaScript receives the operation outcome.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn prompt_resource_secret<'env>(
        &self,
        env: &'env Env,
        target: String,
        id: String,
        revision: i64,
        labels: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.promptResourceSecret", |core, done| {
            let text =
                serde_json::from_str(&labels).map_err(|_| crate::credential_input::error())?;
            match crate::credential_input::prompt(&text)? {
                Some(secret) => {
                    core.replace_resource_secret(&target, id, revision, Some(secret), done)
                }
                None => {
                    done(Ok(serde_json::Value::Bool(false)));
                    Ok(())
                }
            }
        })
    }

    /// Trusted client operation for the environment settings window.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn resolve_environment_resource<'env>(
        &self,
        env: &'env Env,
        target: String,
        id: String,
        revision: i64,
    ) -> napi::Result<Object<'env>> {
        self.queue(
            env,
            "CoreRuntime.resolveEnvironmentResource",
            |core, done| core.resolve_environment_resource(&target, id, revision, done),
        )
    }

    /// Trusted client operation for the environment settings window.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn check_environment_resource<'env>(
        &self,
        env: &'env Env,
        target: String,
        id: String,
        revision: i64,
        addresses: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.checkEnvironmentResource", |core, done| {
            core.check_environment_resource(&target, id, revision, &addresses, done)
        })
    }

    /// Selectable environments of a known workspace or live session.
    #[napi(
        ts_args_type = "workspace: string, session?: string | null, preferred?: string | null",
        ts_return_type = "Promise<string>",
        catch_unwind
    )]
    pub fn environment_choices<'env>(
        &self,
        env: &'env Env,
        workspace: String,
        session: Option<String>,
        preferred: Option<String>,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.environmentChoices", |c, done| {
            c.environment_choices(workspace.into(), session, preferred, done)
        })
    }
    /// Switch one idle session's binding.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn select_environment<'env>(
        &self,
        env: &'env Env,
        session: String,
        choice: String,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.selectEnvironment", |c, done| {
            c.select_environment(session, &choice, done)
        })
    }

    /// Inspect or apply a native confirmation on the main-process-only Core API.
    #[napi(ts_return_type = "Promise<string>", catch_unwind)]
    pub fn environment_approval<'env>(
        &self,
        env: &'env Env,
        answer: String,
        confirmed: bool,
    ) -> napi::Result<Object<'env>> {
        self.queue(env, "CoreRuntime.environmentApproval", |c, done| {
            c.environment_approval(&answer, confirmed, done)
        })
    }
}
