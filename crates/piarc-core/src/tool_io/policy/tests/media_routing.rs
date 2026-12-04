use super::*;
use crate::secrets::{MemorySecretStore, SecretsConfig, SecretsService, test_master_key_name};
use crate::tool_io::media::MediaModels;

async fn setup() -> (Fixture, ToolIo, SecretsService) {
    let f = Fixture::new().await;
    let dir = f.root.join("data");
    let vault = SecretsService::new(
        SecretsConfig::with_master_key(&dir, test_master_key_name("media-routing")),
        Arc::new(MemorySecretStore::new()),
    );
    let io = f.io.clone().with_secrets(vault.clone());
    let public = "https://gateway.invalid/v1";
    let record = |id: &str, kind: &str| json!({"id":id,"kind":kind,"hasCredential":true});
    let mut gateway = record("relay", "custom");
    gateway["api"] = json!("openai-responses");
    gateway["baseUrl"] = json!(public);
    gateway["models"] = json!(["chat"]);
    std::fs::write(
        dir.join("settings.json"),
        json!({"modelProviders":{"providers":[gateway,record("openai","builtin")]}}).to_string(),
    )
    .unwrap();
    (f, io, vault)
}

#[tokio::test]
async fn reports_distinct_subscription_scopes_without_exposing_tokens() {
    let (_f, io, vault) = setup().await;
    for id in ["openai", "openai-codex"] {
        vault.store_value(&format!("oauth/{id}"),json!({"type":"oauth","access":"private-fixture-access","refresh":"private-fixture-refresh"}).as_object().cloned()).await.unwrap();
    }
    let catalog = io.media_settings().await.unwrap();
    let items = catalog
        .pointer("/routing/connections")
        .unwrap()
        .as_array()
        .unwrap();
    for (auth, state) in [
        ("tokenSharing", "unsupported"),
        ("legacyCodex", "unknown"),
        ("openaiApiKey", "requiresConfiguration"),
    ] {
        assert!(
            items
                .iter()
                .any(|item| item["auth"] == auth && item["status"] == state)
        );
    }
    assert!(!catalog.to_string().contains("private-fixture"));
    assert!(io.offered_media_tools(SESSION).await.unwrap().is_empty());
}

fn image_models() -> MediaModels {
    MediaModels {
        image: "image-model".into(),
        edit_image: true,
        video: String::new(),
        speech: String::new(),
        first_frame: false,
    }
}

#[tokio::test]
async fn rechecks_gateway_binding_and_key_rotation() {
    let (_f, io, vault) = setup().await;
    let public = "https://gateway.invalid/v1";
    let grant = image_models();
    let credential = |base: &str, revision: &str| json!({"type":"api_key","key":"private-fixture-key","env":{"PIARC_BOUND_API":"openai-responses","PIARC_BOUND_BASE_URL":base,"PIARC_CHANGE_ID":revision}});
    vault
        .store_value(
            "provider/relay",
            credential(public, "v1").as_object().cloned(),
        )
        .await
        .unwrap();
    io.set_media_routing(
        "connection:relay".into(),
        Some("relay".into()),
        None,
        Some(grant.clone()),
    )
    .await
    .unwrap();
    assert_eq!(io.offered_media_tools(SESSION).await.unwrap().len(), 2);
    for (base, revision) in [("https://other.invalid", "v1"), (public, "v2")] {
        vault
            .store_value(
                "provider/relay",
                credential(base, revision).as_object().cloned(),
            )
            .await
            .unwrap();
        assert!(io.offered_media_tools(SESSION).await.unwrap().is_empty());
    }
    assert!(
        io.set_media_routing(
            "auto".into(),
            Some("relay".into()),
            Some("https://chatgpt.com/backend-api".into()),
            Some(grant.clone())
        )
        .await
        .is_err()
    );
}

#[tokio::test]
async fn official_api_grant_is_bound_to_its_own_origin_and_never_used_in_subscription_mode() {
    let (_f, io, vault) = setup().await;
    let public = "https://gateway.invalid/v1";
    let grant = image_models();
    vault
        .store_value(
            "provider/openai",
            json!({"type":"api_key","key":"private-fixture-api","env":{"PIARC_CHANGE_ID":"v1"}})
                .as_object()
                .cloned(),
        )
        .await
        .unwrap();
    assert_eq!(io.offered_media_tools(SESSION).await.unwrap().len(), 3);
    assert!(
        io.set_media_routing(
            "auto".into(),
            Some("openai".into()),
            Some(public.into()),
            Some(grant.clone())
        )
        .await
        .is_err()
    );
    io.set_media_routing(
        "connection:openai".into(),
        Some("openai".into()),
        None,
        Some(grant),
    )
    .await
    .unwrap();
    assert_eq!(io.offered_media_tools(SESSION).await.unwrap().len(), 2);
    io.set_media_routing("subscription".into(), None, None, None)
        .await
        .unwrap();
    assert!(io.offered_media_tools(SESSION).await.unwrap().is_empty());
}
