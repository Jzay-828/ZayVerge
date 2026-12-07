//! React to OS network interface changes and sleep/resume events.
//!
//! - macOS: re-applies the system proxy when the primary network service changes.
//! - Windows: watches IP interface changes (`NotifyIpInterfaceChange`) and power resume
//!   events (`PowerRegisterSuspendResumeNotification`, covering both S3 sleep and Modern
//!   Standby), then debounces and heals stale Fake-IP/DNS caches, zombie connections, and
//!   Windows system proxy state without any UI friction.

#[cfg(target_os = "macos")]
mod macos_impl {
    use crate::{config::Config, core::CoreManager, core::proxy_control, process::AsyncHandler};
    use clash_verge_logging::{Type, logging};
    use parking_lot::Mutex;
    use sysproxy::NetworkServiceMonitor;

    static MONITOR: Mutex<Option<NetworkServiceMonitor>> = Mutex::new(None);

    pub fn is_armed() -> bool {
        MONITOR.lock().is_some()
    }

    /// Subscribe to the primary IPv4 service on the main run loop. Armed on return, so a service
    /// appearing from here on is never missed.
    pub fn start() {
        match NetworkServiceMonitor::start(|| {
            AsyncHandler::spawn(reapply);
        }) {
            Ok(monitor) => {
                *MONITOR.lock() = Some(monitor);
                logging!(
                    debug,
                    Type::Core,
                    "network watch armed; the system proxy is re-applied on network changes"
                );
            }
            Err(error) => logging!(
                warn,
                Type::Core,
                "could not watch the network; the proxy is not re-applied on changes: {error}"
            ),
        }
    }

    async fn reapply() {
        // Config lock first, then lifecycle: the repo's order. Holding both also means the config
        // read below is committed state, not a patch that may still roll back.
        let _config_write = Config::lock_config_write().await;
        let manager = CoreManager::global();
        let _life = manager.lifecycle_lock.lock().await;
        // Checked under the locks: a task that queued behind a restart may be stale by now.
        if !Config::verge()
            .await
            .latest_arc()
            .enable_system_proxy
            .unwrap_or_default()
        {
            return;
        }
        if !proxy_control::has_network_service().await {
            logging!(
                debug,
                Type::Core,
                "network changed without a service to write the proxy on; waiting for the next change"
            );
            return;
        }
        if let Err(error) = manager.apply_proxy_after_start().await {
            logging!(
                warn,
                Type::Core,
                "failed to re-apply the system proxy after a network change: {error:#}"
            );
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use crate::{
        config::Config,
        core::{CoreManager, handle::Handle, manager::RunningMode},
        process::AsyncHandler,
    };
    use clash_verge_logging::{Type, logging};
    use parking_lot::Mutex;
    use std::{
        ffi::c_void,
        ptr,
        sync::{
            LazyLock,
            atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        },
        time::{Duration, Instant},
    };
    use tokio::sync::Notify;
    use windows_sys::Win32::{
        Foundation::{HANDLE, NO_ERROR},
        NetworkManagement::IpHelper::{
            CancelMibChangeNotify2, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE, NotifyIpInterfaceChange,
        },
        Networking::WinSock::AF_UNSPEC,
        System::Power::{
            DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, HPOWERNOTIFY, PowerRegisterSuspendResumeNotification,
            PowerUnregisterSuspendResumeNotification,
        },
        UI::WindowsAndMessaging::{
            DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMECRITICAL, PBT_APMRESUMESUSPEND,
        },
    };

    const REASON_NETWORK_CHANGE: u32 = 1 << 0;
    const REASON_POWER_RESUME: u32 = 1 << 1;

    /// Wait for DHCP / DNS / Wi-Fi association to settle before flushing caches and sockets.
    const DEBOUNCE_WINDOW: Duration = Duration::from_millis(1800);
    /// Prevent rapid heal storms when multiple virtual interfaces flap in sequence.
    const MIN_HEAL_COOLDOWN: Duration = Duration::from_secs(4);
    /// Skip noisy interface events caused right after ZayVerge itself starts or reloads TUN.
    const POST_CORE_UPDATE_GRACE: Duration = Duration::from_secs(3);

    struct WindowsWatchGuard {
        net_handle: HANDLE,
        power_handle: HPOWERNOTIFY,
        // Keep the callback subscription parameters pinned at a stable heap address for the
        // lifetime of the power notification registration.
        _power_params: Option<Box<DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS>>,
    }

    // SAFETY: Win32 notification handles are process-global opaque pointers that are only
    // mutated behind the static Mutex during start/drop.
    unsafe impl Send for WindowsWatchGuard {}

    impl Drop for WindowsWatchGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.net_handle.is_null() {
                    let _ = CancelMibChangeNotify2(self.net_handle);
                    self.net_handle = ptr::null_mut();
                }
                if self.power_handle != 0 {
                    let _ = PowerUnregisterSuspendResumeNotification(self.power_handle);
                    self.power_handle = 0;
                }
            }
        }
    }

    static WATCH_GUARD: Mutex<Option<WindowsWatchGuard>> = Mutex::new(None);
    static WORKER_STARTED: AtomicBool = AtomicBool::new(false);
    static PENDING_REASONS: AtomicU32 = AtomicU32::new(0);
    static TRIGGER_SEQ: AtomicU64 = AtomicU64::new(0);
    static TRIGGER_NOTIFY: LazyLock<Notify> = LazyLock::new(Notify::new);

    #[allow(dead_code)]
    pub fn is_armed() -> bool {
        WATCH_GUARD.lock().is_some()
    }

    const fn format_reasons(mask: u32) -> &'static str {
        match (
            mask & REASON_NETWORK_CHANGE != 0,
            mask & REASON_POWER_RESUME != 0,
        ) {
            (true, true) => "power-resume+network-change",
            (false, true) => "power-resume",
            (true, false) => "network-change",
            (false, false) => "unknown",
        }
    }

    fn should_run_heal(
        now: Instant,
        last_heal: Option<Instant>,
        last_core_update: Option<Instant>,
        reason_mask: u32,
    ) -> bool {
        if reason_mask == 0 {
            return false;
        }
        // Always honor power-resume even shortly after a config reload, while suppressing
        // self-inflicted interface-change noise right after a TUN/core update.
        if reason_mask == REASON_NETWORK_CHANGE
            && last_core_update.is_some_and(|ts| now.saturating_duration_since(ts) < POST_CORE_UPDATE_GRACE)
        {
            return false;
        }
        if last_heal.is_some_and(|ts| now.saturating_duration_since(ts) < MIN_HEAL_COOLDOWN) {
            return false;
        }
        true
    }

    fn enqueue_heal(reason_bit: u32) {
        PENDING_REASONS.fetch_or(reason_bit, Ordering::AcqRel);
        TRIGGER_SEQ.fetch_add(1, Ordering::AcqRel);
        TRIGGER_NOTIFY.notify_one();
    }

    unsafe extern "system" fn ip_interface_change_cb(
        _caller_context: *const c_void,
        _row: *const MIB_IPINTERFACE_ROW,
        _notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        enqueue_heal(REASON_NETWORK_CHANGE);
    }

    unsafe extern "system" fn power_resume_cb(
        _context: *const c_void,
        event_type: u32,
        _setting: *const c_void,
    ) -> u32 {
        if matches!(
            event_type,
            PBT_APMRESUMEAUTOMATIC | PBT_APMRESUMESUSPEND | PBT_APMRESUMECRITICAL
        ) {
            enqueue_heal(REASON_POWER_RESUME);
        }
        NO_ERROR
    }

    pub fn start() {
        let mut guard_slot = WATCH_GUARD.lock();
        if guard_slot.is_some() {
            return;
        }

        let mut net_handle: HANDLE = ptr::null_mut();
        let net_status = unsafe {
            NotifyIpInterfaceChange(
                AF_UNSPEC,
                Some(ip_interface_change_cb),
                ptr::null(),
                false,
                &mut net_handle,
            )
        };
        if net_status != NO_ERROR {
            logging!(
                warn,
                Type::Core,
                "[NetworkWatch] NotifyIpInterfaceChange failed with Win32 error {net_status}"
            );
            net_handle = ptr::null_mut();
        }

        let mut power_params = Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
            Callback: Some(power_resume_cb),
            Context: ptr::null_mut(),
        });
        let mut raw_power_handle: *mut c_void = ptr::null_mut();
        let power_status = unsafe {
            PowerRegisterSuspendResumeNotification(
                DEVICE_NOTIFY_CALLBACK,
                (&raw mut *power_params).cast::<c_void>(),
                &mut raw_power_handle,
            )
        };
        let (power_handle, registered_params): (HPOWERNOTIFY, Option<Box<DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS>>) =
            if power_status == NO_ERROR {
                (raw_power_handle as HPOWERNOTIFY, Some(power_params))
            } else {
                logging!(
                    warn,
                    Type::Core,
                    "[NetworkWatch] PowerRegisterSuspendResumeNotification failed with Win32 error {power_status}"
                );
                (0, None)
            };

        if net_handle.is_null() && power_handle == 0 {
            return;
        }

        *guard_slot = Some(WindowsWatchGuard {
            net_handle,
            power_handle,
            _power_params: registered_params,
        });
        drop(guard_slot);

        if !WORKER_STARTED.swap(true, Ordering::AcqRel) {
            AsyncHandler::spawn(heal_worker_loop);
        }

        logging!(
            info,
            Type::Core,
            "[NetworkWatch] Windows network & sleep/resume self-healing watcher armed"
        );
    }

    async fn heal_worker_loop() {
        let mut last_heal: Option<Instant> = None;

        loop {
            TRIGGER_NOTIFY.notified().await;

            // Debounce bursty OS notifications until network interfaces settle.
            loop {
                let seq = TRIGGER_SEQ.load(Ordering::Acquire);
                tokio::time::sleep(DEBOUNCE_WINDOW).await;
                if TRIGGER_SEQ.load(Ordering::Acquire) == seq {
                    break;
                }
            }

            let reasons = PENDING_REASONS.swap(0, Ordering::AcqRel);
            if Handle::global().is_exiting() {
                break;
            }

            let manager = CoreManager::global();
            if matches!(*manager.get_running_mode(), RunningMode::NotRunning) {
                continue;
            }

            let now = Instant::now();
            let last_core_update = manager.get_last_update().map(|ts| *ts);
            if !should_run_heal(now, last_heal, last_core_update, reasons) {
                logging!(
                    debug,
                    Type::Core,
                    "[NetworkWatch] skipped heal (reason={}) due to cooldown/grace window",
                    format_reasons(reasons)
                );
                continue;
            }

            last_heal = Some(now);
            perform_self_heal(format_reasons(reasons)).await;
        }
    }

    async fn perform_self_heal(reason: &'static str) {
        let mihomo = Handle::mihomo();

        let (fakeip_res, dns_res, close_res) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(3), mihomo.flush_fakeip()),
            tokio::time::timeout(Duration::from_secs(3), mihomo.flush_dns()),
            tokio::time::timeout(Duration::from_secs(3), mihomo.close_all_connections()),
        );

        let fakeip_ok = matches!(fakeip_res, Ok(Ok(())));
        let dns_ok = matches!(dns_res, Ok(Ok(())));
        let close_ok = matches!(close_res, Ok(Ok(())));

        // Re-verify system proxy binding if enabled, in case a network switch or VPN reset it.
        let mut proxy_reapplied = false;
        if Config::verge()
            .await
            .latest_arc()
            .enable_system_proxy
            .unwrap_or_default()
        {
            let _config_write = Config::lock_config_write().await;
            let manager = CoreManager::global();
            let _life = manager.lifecycle_lock.lock().await;
            if !Handle::global().is_exiting()
                && !matches!(*manager.get_running_mode(), RunningMode::NotRunning)
                && Config::verge()
                    .await
                    .latest_arc()
                    .enable_system_proxy
                    .unwrap_or_default()
            {
                match manager.apply_proxy_after_start().await {
                    Ok(()) => proxy_reapplied = true,
                    Err(err) => logging!(
                        warn,
                        Type::Core,
                        "[NetworkWatch] failed to re-apply system proxy during self-heal ({reason}): {err:#}"
                    ),
                }
            }
        }

        logging!(
            info,
            Type::Core,
            "[NetworkWatch] Self-heal completed (reason={reason}): fakeip={fakeip_ok}, dns={dns_ok}, close_conns={close_ok}, sysproxy_reapplied={proxy_reapplied}"
        );
    }

    #[cfg(test)]
    mod tests {
        use super::{
            MIN_HEAL_COOLDOWN, POST_CORE_UPDATE_GRACE, REASON_NETWORK_CHANGE, REASON_POWER_RESUME, format_reasons,
            should_run_heal,
        };
        use std::time::{Duration, Instant};

        #[test]
        fn format_reasons_covers_all_combinations() {
            assert_eq!(format_reasons(REASON_NETWORK_CHANGE), "network-change");
            assert_eq!(format_reasons(REASON_POWER_RESUME), "power-resume");
            assert_eq!(
                format_reasons(REASON_NETWORK_CHANGE | REASON_POWER_RESUME),
                "power-resume+network-change"
            );
            assert_eq!(format_reasons(0), "unknown");
        }

        #[test]
        fn should_run_heal_respects_grace_and_cooldown() {
            let base = Instant::now();
            assert!(!should_run_heal(base, None, None, 0));
            assert!(should_run_heal(base, None, None, REASON_NETWORK_CHANGE));

            // Suppress network-change noise right after a core update
            let after_update = base + POST_CORE_UPDATE_GRACE - Duration::from_millis(500);
            assert!(!should_run_heal(after_update, None, Some(base), REASON_NETWORK_CHANGE));
            // But always allow power resume even right after a core update
            assert!(should_run_heal(after_update, None, Some(base), REASON_POWER_RESUME));

            // Respect cooldown after a recent heal
            let within_cooldown = base + MIN_HEAL_COOLDOWN - Duration::from_millis(500);
            assert!(!should_run_heal(within_cooldown, Some(base), None, REASON_POWER_RESUME));
            let past_cooldown = base + MIN_HEAL_COOLDOWN + Duration::from_millis(100);
            assert!(should_run_heal(past_cooldown, Some(base), None, REASON_POWER_RESUME));
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos_impl::{is_armed, start};

#[cfg(target_os = "windows")]
pub use windows_impl::start;
