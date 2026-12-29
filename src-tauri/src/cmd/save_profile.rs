use super::{CmdResult, coded_error};
use crate::{
    cmd::StringifyErr as _,
    cmd::validate::{ValidationNoticeTarget, handle_validation_notice},
    config::{Config, IProfiles, PrfItem},
    core::auto_backup::{AutoBackupManager, AutoBackupTrigger},
    core::{
        CoreManager, handle,
        validate::{CoreConfigValidator, ValidationOutcome},
    },
    utils::dirs,
};
use clash_verge_logging::{Type, logging};
use smartstring::alias::String;
use tokio::fs;

/// 保存profiles的配置
#[tauri::command]
#[specta::specta]
pub async fn save_profile_file(
    index: std::string::String,
    file_data: Option<std::string::String>,
    expected_content: Option<std::string::String>,
) -> CmdResult<ValidationOutcome> {
    let index: String = index.into();
    let file_data = file_data.map(String::from);
    let file_data = match file_data {
        Some(d) => d,
        None => return Ok(ValidationOutcome::Valid),
    };

    let backup_trigger = match index.as_str() {
        "Merge" => Some(AutoBackupTrigger::GlobalMerge),
        "Script" => Some(AutoBackupTrigger::GlobalScript),
        _ => None,
    };

    let _profile_write_guard = crate::config::profiles::PROFILE_WRITE_LOCK.lock().await;

    // 在异步操作前获取必要元数据并释放锁
    let (rel_path, is_merge_file, is_script_file, is_seq_file, affects_runtime) = {
        let profiles = Config::profiles().await;
        let profiles_guard = profiles.latest_arc();
        let item = profiles_guard.get_item(&index).stringify_err()?;
        let is_merge = item.itype.as_ref().is_some_and(|t| t == "merge");
        let is_seq = item
            .itype
            .as_ref()
            .is_some_and(|t| matches!(t.as_str(), "rules" | "proxies" | "groups"));
        let path = item.file.clone().ok_or("file field is null")?;
        let is_script = item.itype.as_ref().is_some_and(|t| t == "script") || path.ends_with(".js");
        let affects_runtime = profile_affects_runtime(&profiles_guard, &index);
        (path, is_merge, is_script, is_seq, affects_runtime)
    };

    let profiles_dir = dirs::app_profiles_dir().stringify_err()?;
    let file_path = profiles_dir.join(rel_path.as_str());
    let file_path_str = file_path.to_string_lossy().to_string();

    // Validate SeqMap fragments (rules/proxies/groups) in memory before touching disk
    if is_seq_file {
        if let Err(err) = serde_yaml_ng::from_str::<crate::enhance::seq::SeqMap>(&file_data) {
            let outcome = ValidationOutcome::invalid_from_message(String::from(format!(
                "YAML 规则/节点格式错误: {err}"
            )));
            handle_validation_notice(&outcome, ValidationNoticeTarget::Merge, "规则/节点配置文件");
            return Ok(outcome);
        }
    }

    // 读取原始内容（在释放profiles_guard后进行）
    let original_existed = fs::try_exists(&file_path).await.map_err(|err| {
        String::from(format!(
            "failed to check profile file \"{}\": {err}",
            file_path.display()
        ))
    })?;
    let original_content = if original_existed {
        PrfItem {
            file: Some(rel_path.clone()),
            ..Default::default()
        }
        .read_file()
        .await
        .stringify_err()?
    } else {
        String::new()
    };
    if expected_content
        .as_deref()
        .is_some_and(|expected| expected != original_content.as_str())
    {
        return Err(coded_error(
            "PROFILE_EDIT_CONFLICT",
            "The profile changed during editing. Reload it and try again.",
        ));
    }

    // For non-seq files, validate syntax in a staging temp file before overwriting the live profile
    if !is_seq_file {
        let ext = file_path.extension().and_then(|e| e.to_str()).unwrap_or("yaml");
        let stage_name = format!(
            ".zayverge-validate-{}-{}.{ext}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        );
        let stage_path = profiles_dir.join(stage_name);
        let stage_path_str = stage_path.to_string_lossy().to_string();
        fs::write(&stage_path, &file_data).await.stringify_err()?;
        let pre_validation = CoreConfigValidator::validate_config_file_outcome(&stage_path_str, Some(is_merge_file)).await;
        let _ = fs::remove_file(&stage_path).await;
        match pre_validation {
            Ok(outcome) if outcome.is_valid() => {}
            Ok(outcome) => {
                let (target, file_type) = if is_script_file {
                    (ValidationNoticeTarget::Script, "脚本文件")
                } else if is_merge_file {
                    (ValidationNoticeTarget::Merge, "合并配置文件")
                } else {
                    (ValidationNoticeTarget::Runtime, "YAML配置文件")
                };
                logging!(warn, Type::Config, "[cmd配置save] 文件预校验失败: {}", outcome);
                handle_validation_notice(&outcome, target, file_type);
                return Ok(outcome);
            }
            Err(e) => {
                logging!(error, Type::Config, "[cmd配置save] 预校验过程发生错误: {e:#}");
                return Err(e.to_string().into());
            }
        }
    }

    // 保存新的配置文件
    fs::write(&file_path, &file_data).await.stringify_err()?;

    let changes_applied = handle_saved_profile_file(
        &file_path_str,
        &file_path,
        &original_content,
        original_existed,
        affects_runtime,
    )
    .await?;

    if changes_applied.is_valid()
        && let Some(trigger) = backup_trigger
    {
        AutoBackupManager::trigger_backup(trigger);
    }

    Ok(changes_applied)
}

async fn restore_original(
    file_path: &std::path::Path,
    original_content: &str,
    original_existed: bool,
) -> CmdResult<()> {
    if original_existed {
        fs::write(file_path, original_content).await.stringify_err()
    } else {
        fs::remove_file(file_path).await.stringify_err()
    }
}

fn profile_affects_runtime(profiles: &IProfiles, index: &str) -> bool {
    let Some(current_uid) = profiles.current.as_ref() else {
        return false;
    };
    if current_uid == index || index == "Merge" || index == "Script" {
        return true;
    }

    let Ok(item) = profiles.get_item(current_uid) else {
        return false;
    };
    [
        item.current_merge().map_or("Merge", String::as_str),
        item.current_script().map_or("Script", String::as_str),
        item.current_rules().map_or("Rules", String::as_str),
        item.current_proxies().map_or("Proxies", String::as_str),
        item.current_groups().map_or("Groups", String::as_str),
    ]
    .contains(&index)
}

async fn handle_saved_profile_file(
    _file_path_str: &str,
    file_path: &std::path::Path,
    original_content: &str,
    original_existed: bool,
    affects_runtime: bool,
) -> CmdResult<ValidationOutcome> {
    if !affects_runtime {
        return Ok(ValidationOutcome::Valid);
    }

    logging!(
        info,
        Type::Config,
        "[cmd配置save] 保存项影响当前运行时配置，开始统一应用"
    );
    match CoreManager::global().update_config_forced().await {
        Ok(outcome) if outcome.is_valid() => {
            handle::Handle::refresh_clash();
            Ok(ValidationOutcome::Valid)
        }
        Ok(outcome) => {
            logging!(warn, Type::Config, "[cmd配置save] 运行时配置应用失败: {}", outcome);
            restore_original(file_path, original_content, original_existed).await?;
            handle_validation_notice(&outcome, ValidationNoticeTarget::Runtime, "运行时配置");
            Ok(outcome)
        }
        Err(err) => {
            logging!(error, Type::Config, "[cmd配置save] 运行时配置应用错误: {err:#}");
            restore_original(file_path, original_content, original_existed).await?;
            Err(err.to_string().into())
        }
    }
}
