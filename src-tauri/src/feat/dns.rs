use crate::core::notify::{Refresh, announce};
use anyhow::{Result, ensure};
use clash_verge_draft::DraftTransaction;
use serde::Serialize;
use serde_yaml_ng::Mapping;
use smartstring::alias::String;
use std::sync::Arc;

use crate::{
    config::{
        Config,
        dns::{ProfileDnsSettings, dns_override_source},
        profiles::PROFILE_WRITE_LOCK,
        snapshot::{capture_files, restore_files},
    },
    constants::files::{DNS_CONFIG, RUNTIME_CONFIG},
    core::{CoreManager, proxy_control},
    utils::{dirs, help, yaml_emitter},
};

pub async fn save_dns_config(config: Mapping) -> Result<()> {
    let yaml = yaml_emitter::to_mihomo_config_string(&config)?;
    let candidate = serde_yaml_ng::from_str::<Mapping>(&yaml)?;
    let _profile_write = PROFILE_WRITE_LOCK.lock().await;
    let config_write = Config::lock_config_write().await;
    let home = dirs::app_home_dir()?;
    let dns_path = home.join(DNS_CONFIG);
    let profiles = Config::profiles().await.data_arc();
    let verge = Config::verge().await.data_arc();
    if !profiles
        .current
        .as_deref()
        .is_some_and(|uid| verge.dns_settings_for(uid).enabled)
    {
        return help::save_yaml_str(&dns_path, &yaml).await;
    }

    let manager = CoreManager::global();
    let update = manager.claim_config_update(&config_write)?;
    let runtime = Config::runtime().await;
    let transaction = DraftTransaction::begin(vec![&runtime])?;
    let original = runtime.data_arc();
    let mut snapshots = Vec::new();
    let result = manager
        .update_config_with_candidate(&update, Config::generate_with_dns(&profiles, Some(candidate)), async {
            let before = capture_files(&[dns_path.clone(), home.join(RUNTIME_CONFIG)]).await?;
            help::save_yaml_str(&dns_path, &yaml).await?;
            snapshots = before;
            Ok(())
        })
        .await;
    if let Err(error) = result {
        transaction.rollback();
        // A replacement core may already be running even if restoring the system proxy failed.
        if !Arc::ptr_eq(&original, &runtime.data_arc()) {
            announce(Refresh::Clash);
        } else if let Err(rollback) = restore_files(&snapshots).await {
            return Err(proxy_control::rollback_failure(error, rollback));
        }
        return Err(error);
    }
    transaction.commit();
    drop(update);
    drop(config_write);
    announce(Refresh::Clash);
    Ok(())
}

#[derive(Serialize, specta::Type)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DnsOverrideOutcome {
    Applied,
    ConfirmationRequired {
        #[specta(type = std::string::String)]
        source: String,
    },
}

pub async fn set_dns_override(
    profile_uid: String,
    enabled: bool,
    confirmation: Option<String>,
) -> Result<DnsOverrideOutcome> {
    let _profile_write = PROFILE_WRITE_LOCK.lock().await;
    let _config_write = Config::lock_config_write().await;
    let profiles = Config::profiles().await.data_arc();
    ensure!(
        profiles.current.as_ref() == Some(&profile_uid),
        "The active profile changed; retry the DNS setting"
    );
    let source = dns_override_source(
        profiles.current.as_deref().unwrap_or_default(),
        &profiles.current_mapping().await?,
    )?;
    if enabled && let Some(source) = source.as_ref().filter(|source| Some(*source) != confirmation.as_ref()) {
        return Ok(DnsOverrideOutcome::ConfirmationRequired { source: source.clone() });
    }

    if enabled {
        let content = tokio::fs::read_to_string(dirs::app_home_dir()?.join(DNS_CONFIG)).await?;
        serde_yaml_ng::from_str::<serde_yaml_ng::Mapping>(&content)?;
    }

    let verge = Config::verge().await;
    let transaction = DraftTransaction::begin(vec![&verge])?;
    verge.edit_draft(|draft| {
        draft.profile_dns_settings.insert(
            profile_uid.clone(),
            ProfileDnsSettings {
                enabled,
                confirmation: if enabled { source } else { None },
            },
        );
    });
    CoreManager::global().update_config_checked().await?;

    let state = Config::runtime().await.data_arc().dns_override.clone();
    let mut outcome = DnsOverrideOutcome::Applied;
    // A subscription update can replace the file while Mihomo is validating it.
    if enabled && let Some(state) = state.filter(|state| !state.enabled) {
        verge.edit_draft(|draft| {
            draft
                .profile_dns_settings
                .insert(profile_uid, ProfileDnsSettings::default());
        });
        if let Some(source) = state.source {
            outcome = DnsOverrideOutcome::ConfirmationRequired { source };
        }
    }

    transaction.commit();
    // Core and memory state remain applied even when persistence fails.
    let result = verge.data_arc().save_file().await;
    announce(Refresh::Verge);
    announce(Refresh::Clash);
    result?;
    Ok(outcome)
}
