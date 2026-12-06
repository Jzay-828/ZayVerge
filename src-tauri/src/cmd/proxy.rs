use super::CmdResult;
use crate::{
    cmd::StringifyErr as _,
    config::Config,
    core::{
        handle::Handle,
        proxy_view::{GroupScope, ProxyViewBuilder, ProxyViewInput, ProxyViewV1},
        tray::Tray,
    },
    process::AsyncHandler,
};
use clash_verge_logging::{Type, logging};
use futures::StreamExt as _;
use serde_yaml_ng::Mapping;
use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri_plugin_mihomo::models::ProxyType;

static BANDWIDTH_TEST_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct ProxyBandwidthResult {
    pub node_name: String,
    pub mbps: f64,
    pub bytes: u64,
    pub duration_ms: u64,
    pub source: String,
}

/// Merges one selection pair into fresh backend state to avoid stale-list overwrites.
#[tauri::command]
#[specta::specta]
pub async fn record_selected_node(group_name: String, node: String) -> CmdResult<()> {
    crate::config::profiles::record_selected_node(&group_name, &node)
        .await
        .stringify_err()
}

#[tauri::command]
#[specta::specta]
pub async fn forget_selected_node(group_name: String) -> CmdResult<()> {
    crate::config::profiles::forget_selected_node(&group_name)
        .await
        .stringify_err()
}

static TRAY_SYNC_RUNNING: AtomicBool = AtomicBool::new(false);
static TRAY_SYNC_PENDING: AtomicBool = AtomicBool::new(false);

fn runtime_group_order(config: Option<&Mapping>) -> Vec<String> {
    let mut seen = HashSet::new();

    config
        .and_then(|config| config.get("proxy-groups"))
        .and_then(|groups| groups.as_sequence())
        .into_iter()
        .flatten()
        .filter_map(|group| group.get("name"))
        .filter_map(|name| name.as_str())
        .filter(|name| !name.is_empty() && *name != "GLOBAL")
        .filter(|name| seen.insert(*name))
        .map(str::to_owned)
        .collect()
}

/// Mirrors Mihomo: `include-all`/`include-all-providers` replace `use` with every provider, sorted.
fn runtime_group_scopes(config: Option<&Mapping>) -> BTreeMap<String, GroupScope> {
    let Some(config) = config else {
        return BTreeMap::new();
    };
    let mut all_providers = config
        .get("proxy-providers")
        .and_then(|providers| providers.as_mapping())
        .into_iter()
        .flat_map(|providers| providers.keys())
        .filter_map(|name| name.as_str())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    all_providers.sort();
    let flag = |group: &Mapping, key: &str| group.get(key).and_then(|value| value.as_bool()) == Some(true);

    config
        .get("proxy-groups")
        .and_then(|groups| groups.as_sequence())
        .into_iter()
        .flatten()
        .filter_map(|group| group.as_mapping())
        .filter_map(|group| {
            let name = group.get("name")?.as_str()?.to_owned();
            let providers = if flag(group, "include-all") || flag(group, "include-all-providers") {
                all_providers.clone()
            } else {
                group
                    .get("use")
                    .and_then(|providers| providers.as_sequence())
                    .into_iter()
                    .flatten()
                    .filter_map(|provider| provider.as_str())
                    .map(str::to_owned)
                    .collect()
            };
            let exclude_types = group
                .get("exclude-type")
                .and_then(|types| types.as_str())
                .filter(|types| !types.is_empty())
                .map(|types| types.split('|').map(str::to_owned).collect())
                .unwrap_or_default();
            Some((
                name,
                GroupScope {
                    providers,
                    exclude_types,
                },
            ))
        })
        .collect()
}

#[tauri::command]
#[specta::specta]
pub async fn get_proxy_view() -> CmdResult<ProxyViewV1> {
    let runtime = Config::runtime().await;
    let latest_runtime = runtime.latest_arc();
    let runtime_group_order = runtime_group_order(latest_runtime.config.as_ref());
    let group_scopes = runtime_group_scopes(latest_runtime.config.as_ref());

    let mihomo = Handle::mihomo();
    let (proxies, providers) = tokio::join!(mihomo.get_proxies(), mihomo.get_proxy_providers(),);
    let proxies = proxies.stringify_err()?;

    Ok(ProxyViewBuilder::build(ProxyViewInput {
        runtime_group_order,
        group_scopes,
        proxies,
        providers: providers.ok(),
    }))
}

#[tauri::command]
#[specta::specta]
pub async fn sync_tray_proxy_selection() -> CmdResult<()> {
    if TRAY_SYNC_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        AsyncHandler::spawn(move || async move {
            run_tray_sync_loop().await;
        });
    } else {
        TRAY_SYNC_PENDING.store(true, Ordering::Release);
    }

    Ok(())
}

async fn run_tray_sync_loop() {
    // Permanent watcher: keeps syncing until a pass finds no pending sync request.
    loop {
        match Tray::global().update_menu().await {
            Ok(_) => {
                logging!(debug, Type::Cmd, "Tray proxy selection synced successfully");
            }
            Err(e) => {
                logging!(error, Type::Cmd, "Failed to sync tray proxy selection: {e:#}");
            }
        }

        if !TRAY_SYNC_PENDING.swap(false, Ordering::AcqRel) {
            TRAY_SYNC_RUNNING.store(false, Ordering::Release);

            if TRAY_SYNC_PENDING.swap(false, Ordering::AcqRel)
                && TRAY_SYNC_RUNNING
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok()
            {
                continue;
            }

            break;
        }
    }
}

async fn download_probe(
    client: &reqwest::Client,
    url: &str,
    max_duration: Duration,
) -> Result<(u64, u64), String> {
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("测速源返回状态码 {}", resp.status().as_u16()));
    }

    let started = Instant::now();
    let mut stream = resp.bytes_stream();
    let mut total_bytes: u64 = 0;

    let _ = tokio::time::timeout(max_duration, async {
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(bytes) => {
                    total_bytes = total_bytes.saturating_add(bytes.len() as u64);
                }
                Err(_) => break,
            }
        }
    })
    .await;

    let elapsed_ms = started.elapsed().as_millis().max(1) as u64;
    if total_bytes < 65_536 {
        return Err("下载数据量不足，节点可能超时或不可用".into());
    }

    Ok((total_bytes, elapsed_ms))
}

#[tauri::command]
#[specta::specta]
pub async fn test_proxy_bandwidth(group_name: String, node_name: String) -> CmdResult<ProxyBandwidthResult> {
    let _guard = BANDWIDTH_TEST_LOCK.lock().await;

    let mut switched_prev: Option<String> = None;
    if !group_name.is_empty()
        && let Ok(proxies) = Handle::mihomo().get_proxies().await
        && let Some(group) = proxies.proxies.get(&group_name)
        && group.proxy_type == ProxyType::Selector
        && group.now.as_deref() != Some(node_name.as_str())
    {
        switched_prev = group.now.clone();
        if let Err(err) = Handle::mihomo().select_node_for_group(&group_name, &node_name).await {
            logging!(warn, Type::Cmd, "bandwidth test temporary switch failed: {err:#}");
            switched_prev = None;
        } else {
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    }

    let port = crate::config::MixedPort::effective().await;
    let client_res = reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))
        .map_err(|e| format!("创建代理失败: {e}"))
        .and_then(|proxy| {
            reqwest::Client::builder()
                .use_rustls_tls()
                .http1_only()
                .no_gzip()
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
                .connect_timeout(Duration::from_secs(5))
                .proxy(proxy)
                .build()
                .map_err(|e| format!("创建测速客户端失败: {e}"))
        });

    let outcome = match client_res {
        Ok(client) => {
            let endpoints = [
                ("Cloudflare", "https://speed.cloudflare.com/__down?bytes=5242880"),
                ("OVH", "https://proof.ovh.net/files/1Mb.dat"),
            ];
            let mut last_err = String::from("测速失败");
            let mut final_res: Option<ProxyBandwidthResult> = None;

            for (source, url) in endpoints {
                match download_probe(&client, url, Duration::from_secs(9)).await {
                    Ok((bytes, duration_ms)) => {
                        let secs = (duration_ms as f64) / 1000.0;
                        let mbps = (((bytes as f64) * 8.0 / (secs * 1_000_000.0)) * 10.0).round() / 10.0;
                        final_res = Some(ProxyBandwidthResult {
                            node_name: node_name.clone(),
                            mbps,
                            bytes,
                            duration_ms,
                            source: source.into(),
                        });
                        break;
                    }
                    Err(err) => {
                        last_err = err;
                    }
                }
            }

            final_res.ok_or_else(|| crate::cmd::CommandFailure::plain(last_err))
        }
        Err(err) => Err(crate::cmd::CommandFailure::plain(err)),
    };

    if let Some(prev) = switched_prev {
        let _ = Handle::mihomo().select_node_for_group(&group_name, &prev).await;
    }

    outcome
}
