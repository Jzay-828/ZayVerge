use crate::core::notify::{NoticeStatus, Refresh, announce};
use crate::{
    cmd,
    config::{Config, IProfiles, PrfItem, PrfOption, profiles},
    core::{
        CoreManager, handle, tray,
        validate::{ValidationOutcome, ValidationSkipReason},
    },
    utils::{
        help::{mask_err, mask_url},
        retry::{RetryError, RetryPolicy, retry},
    },
};
use anyhow::{Result, bail, ensure};
use clash_verge_logging::{Type, logging};
use smartstring::alias::String;
use std::{num::NonZeroUsize, time::Duration};

/// Toggle proxy profile
pub async fn toggle_proxy_profile(profile_index: String) {
    if let Err(err) = cmd::patch_profiles_config_by_profile_index(profile_index.clone()).await {
        logging!(
            error,
            Type::Config,
            "toggle proxy profile {profile_index} failed: {err}"
        );
    }
}

/// Tell the profile which node this group is on now.
///
/// The core is already switched by the time this runs, so failing to record is not a reason to
/// report the switch as failed — but it is worth a log line, because what the profile holds is
/// what gets re-applied the next time a core starts.
async fn record_switched_node(group_name: &str, proxy_name: &str) {
    if let Err(error) = crate::config::profiles::record_selected_node(group_name, proxy_name).await {
        logging!(
            warn,
            Type::Config,
            "切换代理成功但未能记录到配置: {} -> {}, 错误: {error:#}",
            group_name,
            proxy_name
        );
    }
}

pub async fn switch_proxy_node(group_name: &str, proxy_name: &str) {
    match handle::Handle::mihomo()
        .select_node_for_group(group_name, proxy_name)
        .await
    {
        Ok(_) => {
            record_switched_node(group_name, proxy_name).await;
            announce(Refresh::Proxies);
            let _ = tray::Tray::global().update_menu().await;
            return;
        }
        Err(err) => {
            logging!(error, Type::Tray, "切换代理失败: {err:?}");
        }
    }

    match handle::Handle::mihomo()
        .select_node_for_group(group_name, proxy_name)
        .await
    {
        Ok(_) => {
            logging!(info, Type::Tray, "代理切换回退成功: {} -> {}", group_name, proxy_name);
            record_switched_node(group_name, proxy_name).await;
            let _ = tray::Tray::global().update_menu().await;
        }
        Err(err) => {
            logging!(error, Type::Tray, "代理切换最终失败: {err:?}");
        }
    }
}

async fn commit_profile_change(
    force: bool,
    stage: impl FnOnce(&mut IProfiles) -> Result<bool> + Send,
) -> Result<ValidationOutcome> {
    if handle::Handle::global().is_exiting() {
        return Ok(ValidationOutcome::Skipped {
            reason: ValidationSkipReason::Exiting,
        });
    }
    let (profile_write, config_write) = if force {
        (
            profiles::PROFILE_WRITE_LOCK.lock().await,
            Config::lock_config_write().await,
        )
    } else {
        let Ok(profile_write) = profiles::PROFILE_WRITE_LOCK.try_lock() else {
            return Ok(ValidationOutcome::Busy);
        };
        let Ok(config_write) = Config::try_lock_config_write() else {
            return Ok(ValidationOutcome::Busy);
        };
        (profile_write, config_write)
    };
    let result = Config::profiles()
        .await
        .with_data_modify(|mut candidate| async move {
            let original = candidate.clone();
            let apply = stage(&mut candidate)?;
            let guard = if apply {
                match CoreManager::global()
                    .update_config_with_profiles(&mut candidate, &original, force)
                    .await?
                {
                    Ok(guard) => Some(guard),
                    Err(outcome) => return Ok((original, Err(outcome))),
                }
            } else {
                candidate.save_candidate().await?;
                None
            };
            let changed = candidate
                .current
                .clone()
                .filter(|uid| original.current.as_ref() != Some(uid));
            Ok((candidate, Ok((guard, changed))))
        })
        .await?;
    let (guard, changed) = match result {
        Ok(committed) => committed,
        Err(outcome) => return Ok(outcome),
    };
    let applied = guard.is_some();
    if applied {
        profiles::restore_selected_nodes().await;
    }
    drop(guard);
    drop(config_write);
    drop(profile_write);
    if applied {
        announce(Refresh::Clash);
    }
    if let Some(current) = changed {
        handle::Handle::notify_profile_changed(&current);
    }
    announce(Refresh::Profiles);
    Ok(ValidationOutcome::Valid)
}

pub(crate) async fn create_profile(item: PrfItem) -> Result<ValidationOutcome> {
    commit_profile_change(true, |profiles| profiles.stage_append(item)).await
}

async fn should_update_profile(uid: &String, ignore_auto_update: bool) -> Result<Option<(String, PrfItem, bool)>> {
    let profiles = Config::profiles().await;
    let profiles = profiles.data_arc();
    let item = profiles.get_item(uid)?;
    let is_remote = item.itype.as_ref().is_some_and(|s| s == "remote");

    if !is_remote {
        logging!(info, Type::Config, "[订阅更新] 不是远程订阅，跳过更新");
        Ok(None)
    } else if item.url.is_none() {
        logging!(warn, Type::Config, "[订阅更新] 缺少URL，无法更新");
        bail!("failed to get the profile item url");
    } else if !ignore_auto_update && !item.option.as_ref().and_then(|o| o.allow_auto_update).unwrap_or(true) {
        logging!(info, Type::Config, "[订阅更新] 禁止自动更新，跳过更新");
        Ok(None)
    } else {
        logging!(
            info,
            Type::Config,
            "[订阅更新] 远程订阅，URL: {}",
            mask_url(
                item.url
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("Profile URL is None"))?
            )
        );
        Ok(Some((
            item.url.clone().ok_or_else(|| anyhow::anyhow!("Profile URL is None"))?,
            item.clone(),
            profiles.current.as_ref() == Some(uid),
        )))
    }
}

#[tracing::instrument(skip_all, level = "info", fields(uid = %uid, strategy = tracing::field::Empty, configured_elapsed = tracing::field::Empty, clash_elapsed = tracing::field::Empty, system_elapsed = tracing::field::Empty))]
async fn download_profile(
    uid: &String,
    url: &String,
    previous: &PrfItem,
    option: Option<&PrfOption>,
    is_mannual_trigger: bool,
) -> Result<(PrfItem, bool)> {
    let merged_opt = PrfOption::merge(previous.option.as_ref(), option);
    let profile_name = previous.name.as_deref().unwrap_or("Unknown Profile");

    #[derive(Clone, Copy)]
    enum Strategy {
        Configured,
        Clash,
        System,
    }

    let result =
        crate::utils::retry::try_strategies(Strategy::Configured, [Strategy::Clash, Strategy::System], |strategy| {
            let mut options = merged_opt.clone();
            async move {
                let (name, success, failure) = match strategy {
                    Strategy::Configured => (
                        "configured",
                        "[订阅更新] 更新订阅配置成功",
                        "[订阅更新] 直接更新失败: {}，尝试使用Clash代理更新",
                    ),
                    Strategy::Clash => (
                        "clash",
                        "[订阅更新] 使用 Clash代理 更新订阅配置成功",
                        "[订阅更新] Clash代理更新失败: {}，尝试使用系统代理更新",
                    ),
                    Strategy::System => (
                        "system",
                        "[订阅更新] 使用 系统代理 更新订阅配置成功",
                        "[订阅更新] 系统代理更新失败: {}，所有重试均已失败",
                    ),
                };
                match strategy {
                    Strategy::Configured => {}
                    Strategy::Clash | Strategy::System => {
                        let option = options.get_or_insert_with(PrfOption::default);
                        option.self_proxy = Some(matches!(strategy, Strategy::Clash));
                        option.with_proxy = Some(matches!(strategy, Strategy::System));
                    }
                }
                tracing::Span::current().record("strategy", name);
                let started = std::time::Instant::now();
                let result = PrfItem::from_url(url, None, None, options.as_ref()).await;
                let elapsed_field = match strategy {
                    Strategy::Configured => "configured_elapsed",
                    Strategy::Clash => "clash_elapsed",
                    Strategy::System => "system_elapsed",
                };
                tracing::Span::current().record(elapsed_field, tracing::field::debug(started.elapsed()));
                match &result {
                    Ok(_) => logging!(info, Type::Config, "{success}"),
                    Err(error) => logging!(
                        warn,
                        Type::Config,
                        "{}",
                        failure.replace("{}", &mask_err(&format!("{error:#}")))
                    ),
                }
                result
            }
        })
        .await;
    let last_err = match result {
        Ok((strategy, item)) => return Ok((item, !matches!(strategy, Strategy::Configured))),
        Err(error) => error,
    };

    let last_err = mask_err(&last_err.to_string());
    if is_mannual_trigger {
        handle::Handle::notice(
            NoticeStatus::UpdateFailedEvenWithClash,
            format!("{profile_name} - {last_err}"),
        );
    }
    bail!(last_err)
}

async fn apply_download_with_retry<Fut>(
    manual: bool,
    mut apply: impl FnMut() -> Fut + Send,
) -> Result<ValidationOutcome>
where
    Fut: Future<Output = Result<ValidationOutcome>> + Send,
{
    if manual {
        return apply().await;
    }

    let policy = RetryPolicy::fixed(NonZeroUsize::MIN.saturating_add(10), Duration::from_millis(500));
    retry(policy, |_| {
        let attempt = apply();
        async move {
            match attempt.await {
                Ok(
                    outcome @ (ValidationOutcome::Busy
                    | ValidationOutcome::Skipped {
                        reason: ValidationSkipReason::Debounced,
                    }),
                ) => Err(RetryError::Retry(outcome)),
                result => Ok(result),
            }
        }
    })
    .await
    .unwrap_or_else(Ok)
}

#[tracing::instrument(skip_all, level = "info", fields(uid = %uid, manual))]
pub async fn update_profile(uid: &String, option: Option<&PrfOption>, manual: bool) -> Result<()> {
    let Some((url, previous, was_current)) = should_update_profile(uid, manual).await? else {
        if manual {
            let outcome = enhance_profiles().await?;
            ensure!(outcome.is_valid(), "{outcome}");
            announce(Refresh::Clash);
        }
        return Ok(());
    };
    let (download, used_proxy) = download_profile(uid, &url, &previous, option, manual).await?;
    let profile_name = previous.name.as_deref().unwrap_or("Unknown Profile");
    let result = apply_download_with_retry(manual, || {
        commit_profile_change(manual, |profiles| {
            ensure!(
                !was_current || profiles.current.as_ref() == Some(uid),
                "The active profile changed during the update"
            );
            profiles.stage_update(uid, &previous, &download)
        })
    })
    .await;
    let (status, message) = match result {
        Ok(ValidationOutcome::Valid) => {
            if used_proxy {
                handle::Handle::notice(NoticeStatus::UpdateWithClashProxy, profile_name);
            }
            return Ok(());
        }
        Ok(ValidationOutcome::Skipped {
            reason: ValidationSkipReason::Exiting,
        }) => return Ok(()),
        Ok(outcome) => (NoticeStatus::ProfileUpdateRetained, outcome.to_string()),
        Err(error) => (NoticeStatus::UpdateFailed, format!("{error:#}")),
    };
    let message = mask_err(&message);
    logging!(error, Type::Config, "Profile update failed: {message}");
    handle::Handle::notice(status, format!("{profile_name}: {message}"));
    bail!(message)
}

/// 增强配置
pub async fn enhance_profiles() -> Result<ValidationOutcome> {
    CoreManager::global().update_config_forced().await
}

#[cfg(test)]
mod tests {
    use super::{ValidationOutcome, ValidationSkipReason, apply_download_with_retry};
    use std::future::ready;

    #[tokio::test(start_paused = true)]
    async fn scheduled_updates_retry_contention_but_stop_on_exit_and_exhaustion() -> anyhow::Result<()> {
        let mut calls = 0;
        let outcome = apply_download_with_retry(false, || {
            calls += 1;
            ready(Ok(match calls {
                1 => ValidationOutcome::Busy,
                2 => ValidationOutcome::Skipped {
                    reason: ValidationSkipReason::Debounced,
                },
                _ => ValidationOutcome::Valid,
            }))
        })
        .await?;
        assert_eq!((outcome, calls), (ValidationOutcome::Valid, 3));

        let exiting = ValidationOutcome::Skipped {
            reason: ValidationSkipReason::Exiting,
        };
        calls = 0;
        let outcome = apply_download_with_retry(false, || {
            calls += 1;
            ready(Ok(exiting.clone()))
        })
        .await?;
        assert_eq!((outcome, calls), (exiting, 1));

        calls = 0;
        let outcome = apply_download_with_retry(false, || {
            calls += 1;
            ready(Ok(ValidationOutcome::Busy))
        })
        .await?;
        assert_eq!((outcome, calls), (ValidationOutcome::Busy, 11));
        Ok(())
    }
}
