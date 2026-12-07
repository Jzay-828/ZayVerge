pub use clash_verge_media_unlock::UnlockItem;
use chrono::Local;
use reqwest::{Client, Proxy, redirect::Policy};
use serde_json::Value;
use std::time::{Duration, Instant};
use tauri::{command, ipc::Channel};

const UNSUPPORTED_AI_REGIONS: &[&str] = &["CN", "HK", "MO", "RU", "BY", "KP", "IR", "SY", "CU", "AF"];
const UNSUPPORTED_GEMINI_CODES_3: &[&str] = &["CHN", "HKG", "MAC", "RUS", "BLR", "PRK", "IRN", "SYR", "CUB", "AFG"];
const GEMINI_REGION_MARKER: &str = ",2,1,200,\"";

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct AiServiceCheck {
    pub name: String,
    pub status: String,
    pub region: Option<String>,
    pub latency_ms: Option<u32>,
    pub detail: String,
    pub check_time: String,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct NetworkDiagnostics {
    pub exit_ip: Option<String>,
    pub country: Option<String>,
    pub country_code: Option<String>,
    pub city: Option<String>,
    pub isp: Option<String>,
    pub asn: Option<String>,
    pub ipv6_enabled_in_clash: bool,
    pub ipv6_direct_exposed: bool,
    pub direct_ipv6: Option<String>,
    pub tun_enabled: bool,
    pub dns_enhanced_mode: Option<String>,
    pub ai_checks: Vec<AiServiceCheck>,
    pub check_time: String,
}

#[derive(Debug, Clone, serde::Serialize, specta::Type)]
pub struct NodeAiCheckResult {
    pub node_name: String,
    pub resolved_node: String,
    pub exit_ip: Option<String>,
    pub country: Option<String>,
    pub country_code: Option<String>,
    pub city: Option<String>,
    pub isp: Option<String>,
    pub asn: Option<String>,
    pub ai_checks: Vec<AiServiceCheck>,
    pub check_time: String,
}

#[command]
#[specta::specta]
pub fn get_unlock_items() -> Vec<UnlockItem> {
    clash_verge_media_unlock::default_unlock_items()
}

async fn create_client() -> Result<Client, String> {
    let port = crate::config::MixedPort::effective().await;
    let proxy = Proxy::all(format!("http://127.0.0.1:{port}")).map_err(|error| format!("创建代理失败: {error}"))?;

    Client::builder()
        .use_rustls_tls()
        .http1_only()
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .tcp_keepalive(Duration::from_secs(60))
        .proxy(proxy)
        .build()
        .map_err(|error| format!("创建HTTP客户端失败: {error}"))
}

fn build_diag_proxy_client(proxy_url: &str) -> Result<Client, String> {
    let proxy = Proxy::all(proxy_url).map_err(|error| format!("创建代理失败: {error}"))?;

    Client::builder()
        .use_rustls_tls()
        .http1_only()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(8))
        .redirect(Policy::limited(5))
        .proxy(proxy)
        .build()
        .map_err(|error| format!("创建诊断客户端失败: {error}"))
}

async fn create_diag_proxy_client() -> Result<Client, String> {
    let port = crate::config::MixedPort::effective().await;
    build_diag_proxy_client(&format!("http://127.0.0.1:{port}"))
}

fn parse_cf_trace_loc(body: &str) -> Option<String> {
    for line in body.lines() {
        if let Some(loc) = line.strip_prefix("loc=") {
            let trimmed = loc.trim();
            if !trimmed.is_empty() && trimmed != "XX" {
                return Some(trimmed.to_uppercase());
            }
        }
    }
    None
}

fn is_unsupported_ai_region(code: Option<&str>) -> bool {
    code.is_some_and(|c| {
        let up = c.to_uppercase();
        UNSUPPORTED_AI_REGIONS.contains(&up.as_str()) || UNSUPPORTED_GEMINI_CODES_3.contains(&up.as_str())
    })
}

struct ExitIpSnapshot {
    ip: Option<String>,
    country: Option<String>,
    country_code: Option<String>,
    city: Option<String>,
    isp: Option<String>,
    asn: Option<String>,
}

async fn probe_exit_ip(client: &Client) -> ExitIpSnapshot {
    if let Ok(resp) = client.get("https://ipwho.is/").send().await
        && let Ok(json) = resp.json::<Value>().await
        && json.get("success").and_then(Value::as_bool).unwrap_or(false)
    {
        let conn = json.get("connection");
        return ExitIpSnapshot {
            ip: json.get("ip").and_then(Value::as_str).map(ToOwned::to_owned),
            country: json.get("country").and_then(Value::as_str).map(ToOwned::to_owned),
            country_code: json.get("country_code").and_then(Value::as_str).map(ToOwned::to_owned),
            city: json.get("city").and_then(Value::as_str).map(ToOwned::to_owned),
            isp: conn
                .and_then(|c| c.get("isp"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| conn.and_then(|c| c.get("org")).and_then(Value::as_str).map(ToOwned::to_owned)),
            asn: conn
                .and_then(|c| c.get("asn"))
                .and_then(Value::as_u64)
                .map(|n| format!("AS{n}")),
        };
    }

    if let Ok(resp) = client.get("https://api.ip.sb/geoip").send().await
        && let Ok(json) = resp.json::<Value>().await
        && json.get("ip").and_then(Value::as_str).is_some()
    {
        return ExitIpSnapshot {
            ip: json.get("ip").and_then(Value::as_str).map(ToOwned::to_owned),
            country: json.get("country").and_then(Value::as_str).map(ToOwned::to_owned),
            country_code: json.get("country_code").and_then(Value::as_str).map(ToOwned::to_owned),
            city: json.get("city").and_then(Value::as_str).map(ToOwned::to_owned),
            isp: json
                .get("isp")
                .and_then(Value::as_str)
                .or_else(|| json.get("organization").and_then(Value::as_str))
                .map(ToOwned::to_owned),
            asn: json.get("asn").and_then(Value::as_u64).map(|n| format!("AS{n}")),
        };
    }

    ExitIpSnapshot {
        ip: None,
        country: None,
        country_code: None,
        city: None,
        isp: None,
        asn: None,
    }
}

async fn probe_direct_ipv6() -> Option<String> {
    let direct_client = Client::builder()
        .use_rustls_tls()
        .no_proxy()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(3))
        .build()
        .ok()?;

    let resp = direct_client.get("https://api6.ipify.org?format=json").send().await.ok()?;
    let json = resp.json::<Value>().await.ok()?;
    let ip = json.get("ip").and_then(Value::as_str)?.trim().to_owned();
    if ip.contains(':') { Some(ip) } else { None }
}

async fn probe_proxy_ipv6(client: &Client) -> Option<String> {
    let resp = tokio::time::timeout(
        Duration::from_secs(3),
        client.get("https://api6.ipify.org?format=json").send(),
    )
    .await
    .ok()?
    .ok()?;
    let json = resp.json::<Value>().await.ok()?;
    let ip = json.get("ip").and_then(Value::as_str)?.trim().to_owned();
    if ip.contains(':') { Some(ip) } else { None }
}

async fn check_claude(client: &Client) -> AiServiceCheck {
    let now = Local::now().format("%H:%M:%S").to_string();
    let trace_res = client.get("https://claude.ai/cdn-cgi/trace").send().await;

    let region = match trace_res {
        Ok(resp) => resp.text().await.ok().and_then(|body| parse_cf_trace_loc(&body)),
        Err(_) => None,
    };

    if is_unsupported_ai_region(region.as_deref()) {
        return AiServiceCheck {
            name: "Claude".into(),
            status: "Blocked".into(),
            region,
            latency_ms: None,
            detail: "RegionNotSupported".into(),
            check_time: now,
        };
    }

    let api_started = Instant::now();
    match client.get("https://api.anthropic.com/v1/messages").send().await {
        Ok(resp) => {
            let latency = api_started.elapsed().as_millis().min(u32::MAX as u128) as u32;
            let code = resp.status().as_u16();
            if matches!(code, 200 | 400 | 401 | 405) {
                let has_region = region.is_some();
                AiServiceCheck {
                    name: "Claude".into(),
                    status: if has_region { "Available" } else { "Risky" }.into(),
                    region,
                    latency_ms: Some(latency),
                    detail: if has_region {
                        format!("HTTP {code}")
                    } else {
                        format!("TraceFailed / HTTP {code}")
                    },
                    check_time: now,
                }
            } else {
                AiServiceCheck {
                    name: "Claude".into(),
                    status: "Risky".into(),
                    region,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            }
        }
        Err(_) => AiServiceCheck {
            name: "Claude".into(),
            status: "Failed".into(),
            region,
            latency_ms: None,
            detail: "NetworkError".into(),
            check_time: now,
        },
    }
}

async fn check_openai(client: &Client) -> AiServiceCheck {
    let now = Local::now().format("%H:%M:%S").to_string();
    let trace_res = client.get("https://chatgpt.com/cdn-cgi/trace").send().await;

    let region = match trace_res {
        Ok(resp) => resp.text().await.ok().and_then(|body| parse_cf_trace_loc(&body)),
        Err(_) => None,
    };

    if is_unsupported_ai_region(region.as_deref()) {
        return AiServiceCheck {
            name: "OpenAI / Codex".into(),
            status: "Blocked".into(),
            region,
            latency_ms: None,
            detail: "RegionNotSupported".into(),
            check_time: now,
        };
    }

    let api_started = Instant::now();
    match client.get("https://api.openai.com/v1/models").send().await {
        Ok(resp) => {
            let latency = api_started.elapsed().as_millis().min(u32::MAX as u128) as u32;
            let code = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            if body.contains("unsupported_country_region_territory") {
                AiServiceCheck {
                    name: "OpenAI / Codex".into(),
                    status: "Blocked".into(),
                    region,
                    latency_ms: Some(latency),
                    detail: "RegionNotSupported".into(),
                    check_time: now,
                }
            } else if matches!(code, 200 | 401 | 405) {
                AiServiceCheck {
                    name: "OpenAI / Codex".into(),
                    status: "Available".into(),
                    region,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            } else {
                AiServiceCheck {
                    name: "OpenAI / Codex".into(),
                    status: "Risky".into(),
                    region,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            }
        }
        Err(_) => AiServiceCheck {
            name: "OpenAI / Codex".into(),
            status: "Failed".into(),
            region,
            latency_ms: None,
            detail: "NetworkError".into(),
            check_time: now,
        },
    }
}

async fn check_gemini(client: &Client) -> AiServiceCheck {
    let now = Local::now().format("%H:%M:%S").to_string();
    let started = Instant::now();
    match client.get("https://gemini.google.com/").send().await {
        Ok(resp) => {
            let latency = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
            let code = resp.status().as_u16();
            let final_url = resp.url().as_str().to_lowercase();
            let body = resp.text().await.unwrap_or_default();

            // Extract Google's own region marker directly from Gemini's routed response
            // so split-routing rules (e.g. default HK + US for Gemini) are never misjudged.
            let detected_region = body
                .split_once(GEMINI_REGION_MARKER)
                .and_then(|(_, rest)| rest.get(..3))
                .filter(|r| r.bytes().all(|b| b.is_ascii_uppercase()))
                .map(ToOwned::to_owned);

            let blocked_region = is_unsupported_ai_region(detected_region.as_deref())
                || final_url.contains("unavailable")
                || body.contains("isn't currently supported in your country")
                || body.contains("not available in your country");

            if blocked_region {
                AiServiceCheck {
                    name: "Google Gemini".into(),
                    status: "Blocked".into(),
                    region: detected_region,
                    latency_ms: Some(latency),
                    detail: "RegionNotSupported".into(),
                    check_time: now,
                }
            } else if code < 400 {
                AiServiceCheck {
                    name: "Google Gemini".into(),
                    status: "Available".into(),
                    region: detected_region,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            } else {
                AiServiceCheck {
                    name: "Google Gemini".into(),
                    status: "Risky".into(),
                    region: detected_region,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            }
        }
        Err(_) => AiServiceCheck {
            name: "Google Gemini".into(),
            status: "Failed".into(),
            region: None,
            latency_ms: None,
            detail: "NetworkError".into(),
            check_time: now,
        },
    }
}

async fn check_github(client: &Client) -> AiServiceCheck {
    let now = Local::now().format("%H:%M:%S").to_string();
    let started = Instant::now();
    match client.get("https://api.github.com/zen").send().await {
        Ok(resp) => {
            let latency = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
            let code = resp.status().as_u16();
            let rate_limited = resp
                .headers()
                .get("x-ratelimit-remaining")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.trim() == "0");
            if code == 200 || (code == 403 && rate_limited) {
                AiServiceCheck {
                    name: "GitHub / Copilot".into(),
                    status: "Available".into(),
                    region: None,
                    latency_ms: Some(latency),
                    detail: if rate_limited {
                        "RateLimited (Reachable)".into()
                    } else {
                        format!("HTTP {code}")
                    },
                    check_time: now,
                }
            } else {
                AiServiceCheck {
                    name: "GitHub / Copilot".into(),
                    status: "Risky".into(),
                    region: None,
                    latency_ms: Some(latency),
                    detail: format!("HTTP {code}"),
                    check_time: now,
                }
            }
        }
        Err(_) => AiServiceCheck {
            name: "GitHub / Copilot".into(),
            status: "Failed".into(),
            region: None,
            latency_ms: None,
            detail: "NetworkError".into(),
            check_time: now,
        },
    }
}

#[command]
#[specta::specta]
pub async fn check_network_diagnostics() -> Result<NetworkDiagnostics, String> {
    let client = create_diag_proxy_client().await?;

    let clash = crate::config::Config::clash().await;
    let clash_data = clash.data_arc();

    let runtime = crate::config::Config::runtime().await;
    let runtime_cfg = runtime.latest_arc();
    let ipv6_enabled_in_clash = runtime_cfg
        .config
        .as_ref()
        .and_then(|m| m.get("ipv6"))
        .and_then(|v| v.as_bool())
        .or_else(|| clash_data.0.get("ipv6").and_then(|v| v.as_bool()))
        .unwrap_or(false);
    let tun_enabled = runtime_cfg
        .config
        .as_ref()
        .and_then(|m| m.get("tun"))
        .and_then(|v| v.as_mapping())
        .and_then(|t| t.get("enable"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let dns_enhanced_mode = runtime_cfg
        .config
        .as_ref()
        .and_then(|m| m.get("dns"))
        .and_then(|v| v.as_mapping())
        .and_then(|d| d.get("enhanced-mode"))
        .and_then(|v| v.as_str())
        .map(ToOwned::to_owned);

    let (exit_ip, direct_ipv6, proxy_ipv6, claude, openai, gemini, github) = tokio::join!(
        probe_exit_ip(&client),
        probe_direct_ipv6(),
        probe_proxy_ipv6(&client),
        check_claude(&client),
        check_openai(&client),
        check_gemini(&client),
        check_github(&client),
    );

    // When TUN is enabled and Clash IPv6 is enabled, `.no_proxy()` still goes through TUN.
    // Only treat IPv6 as a direct leak when the direct probe returned an IPv6 that does NOT
    // match the proxied IPv6 exit (or when Clash IPv6 is disabled in TUN yet direct IPv6 escapes).
    let ipv6_direct_exposed = match (&direct_ipv6, &proxy_ipv6) {
        (Some(direct), Some(proxied)) if tun_enabled && direct == proxied => false,
        (Some(_), _) => true,
        (None, _) => false,
    };

    Ok(NetworkDiagnostics {
        exit_ip: exit_ip.ip,
        country: exit_ip.country,
        country_code: exit_ip.country_code,
        city: exit_ip.city,
        isp: exit_ip.isp,
        asn: exit_ip.asn,
        ipv6_enabled_in_clash,
        ipv6_direct_exposed,
        direct_ipv6: if ipv6_direct_exposed { direct_ipv6 } else { None },
        tun_enabled,
        dns_enhanced_mode,
        ai_checks: vec![claude, openai, gemini, github],
        check_time: Local::now().format("%H:%M:%S").to_string(),
    })
}

#[command]
#[specta::specta]
pub async fn check_node_ai_unlock(node_name: String) -> Result<NodeAiCheckResult, String> {
    let probe = crate::core::probe_core::EphemeralProbeCore::spawn_for_node(&node_name)
        .await
        .map_err(|err| format!("{err:#}"))?;
    let resolved_node = probe.resolved_node().to_owned();
    let client = build_diag_proxy_client(&probe.proxy_url())?;

    let (exit_ip, claude, openai, gemini, github) = tokio::join!(
        probe_exit_ip(&client),
        check_claude(&client),
        check_openai(&client),
        check_gemini(&client),
        check_github(&client),
    );

    drop(probe);

    Ok(NodeAiCheckResult {
        node_name,
        resolved_node,
        exit_ip: exit_ip.ip,
        country: exit_ip.country,
        country_code: exit_ip.country_code,
        city: exit_ip.city,
        isp: exit_ip.isp,
        asn: exit_ip.asn,
        ai_checks: vec![claude, openai, gemini, github],
        check_time: Local::now().format("%H:%M:%S").to_string(),
    })
}

#[command]
#[specta::specta]
pub async fn check_media_unlock(on_complete: Channel<UnlockItem>) -> Result<Vec<UnlockItem>, String> {
    let client = create_client().await?;
    Ok(clash_verge_media_unlock::check_media_unlock(&client, |item| {
        let _ = on_complete.send(item.clone());
    })
    .await)
}

#[command]
#[specta::specta]
pub async fn check_media_unlock_item(name: String) -> Result<UnlockItem, String> {
    let client = create_client().await?;
    clash_verge_media_unlock::check_media_unlock_item(&client, &name).await
}
