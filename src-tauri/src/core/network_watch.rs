//! React to OS network interface changes and sleep/resume events.
//!
//! - macOS: re-applies the system proxy when the primary network service changes.
//! - Windows: watches IPv4 default-route / unicast changes and power resume events
//!   (`PowerRegisterSuspendResumeNotification`, covering both S3 sleep and Modern Standby).
//!   For network-change notifications, compares the real physical upstream route snapshot
//!   (ignoring TUN/VPN/Teredo/virtual adapters and harmless parameter refreshes such as
//!   `HostNameChanged` / IPv6 RA ticks) so active connections are never spuriously dropped.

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
            atomic::{AtomicBool, AtomicU32, Ordering},
        },
        time::Duration,
    };
    use tokio::{sync::Notify, time::Instant};
    use windows_sys::Win32::{
        Foundation::{HANDLE, NO_ERROR},
        NetworkManagement::{
            IpHelper::{
                CancelMibChangeNotify2, FreeMibTable, GetIfEntry2, GetIpForwardTable2, GetIpInterfaceEntry,
                GetUnicastIpAddressTable, IF_TYPE_PROP_VIRTUAL, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL,
                MIB_IF_ROW2, MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2, MIB_IPINTERFACE_ROW, MIB_NOTIFICATION_TYPE,
                MIB_UNICASTIPADDRESS_ROW, MIB_UNICASTIPADDRESS_TABLE, MibAddInstance, MibDeleteInstance,
                NotifyRouteChange2, NotifyUnicastIpAddressChange,
            },
            Ndis::IfOperStatusUp,
        },
        Networking::WinSock::{AF_INET, SOCKADDR_INET},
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

    /// Wait for DHCP / DNS / Wi-Fi association to settle before healing routes and sockets.
    const DEBOUNCE_WINDOW: Duration = Duration::from_millis(2000);
    /// Prevent rapid heal storms when multiple interfaces flap in sequence.
    const MIN_HEAL_COOLDOWN: Duration = Duration::from_secs(8);
    /// Skip noisy route events caused right after ZayVerge itself starts or reloads TUN.
    const POST_CORE_UPDATE_GRACE: Duration = Duration::from_secs(5);

    const IGNORED_ADAPTER_TOKENS: &[&str] = &[
        "mihomo",
        "clash",
        "wintun",
        "meta tunnel",
        "zayverge",
        "radmin",
        "tailscale",
        "wireguard",
        "zerotier",
        "teredo",
        "loopback",
        "vethernet",
        "hyper-v",
        "vmware",
        "virtualbox",
        "tap-windows",
        "sing-box",
    ];

    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    struct UpstreamSnapshot {
        primary_luid: Option<u64>,
        primary_gateway: Option<[u8; 4]>,
        primary_addrs: Vec<[u8; 4]>,
    }

    impl UpstreamSnapshot {
        const fn is_online(&self) -> bool {
            self.primary_luid.is_some()
        }
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum HealAction {
        Skip,
        NetworkSwitch,
        PowerResume,
    }

    struct WindowsWatchGuard {
        route_handle: HANDLE,
        addr_handle: HANDLE,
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
                if !self.route_handle.is_null() {
                    let _ = CancelMibChangeNotify2(self.route_handle);
                    self.route_handle = ptr::null_mut();
                }
                if !self.addr_handle.is_null() {
                    let _ = CancelMibChangeNotify2(self.addr_handle);
                    self.addr_handle = ptr::null_mut();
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

    const fn is_fakeip_v4(octets: [u8; 4]) -> bool {
        octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)
    }

    const fn is_non_routable_host_v4(octets: [u8; 4]) -> bool {
        octets[0] == 0
            || octets[0] == 127
            || (octets[0] == 169 && octets[1] == 254)
            || is_fakeip_v4(octets)
    }

    fn is_ignored_interface_metadata(if_type: u32, alias: &str, description: &str) -> bool {
        if matches!(
            if_type,
            IF_TYPE_SOFTWARE_LOOPBACK | IF_TYPE_TUNNEL | IF_TYPE_PROP_VIRTUAL
        ) {
            return true;
        }
        let alias_lower = alias.to_ascii_lowercase();
        let desc_lower = description.to_ascii_lowercase();
        IGNORED_ADAPTER_TOKENS
            .iter()
            .any(|token| alias_lower.contains(token) || desc_lower.contains(token))
    }

    fn utf16_z_to_string(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }

    const unsafe fn ipv4_octets_from_sockaddr(addr: &SOCKADDR_INET) -> Option<[u8; 4]> {
        let family = unsafe { addr.si_family };
        if family != AF_INET {
            return None;
        }
        let raw = unsafe { addr.Ipv4.sin_addr.S_un.S_addr };
        Some(raw.to_ne_bytes())
    }

    fn is_physical_up_interface(luid_value: u64) -> bool {
        let mut row = MIB_IF_ROW2::default();
        row.InterfaceLuid.Value = luid_value;
        let status = unsafe { GetIfEntry2(&mut row) };
        if status != NO_ERROR {
            return false;
        }
        if row.OperStatus != IfOperStatusUp {
            return false;
        }
        let alias = utf16_z_to_string(&row.Alias);
        let desc = utf16_z_to_string(&row.Description);
        !is_ignored_interface_metadata(row.Type, &alias, &desc)
    }

    fn interface_ipv4_metric(luid_value: u64) -> u32 {
        let mut row = MIB_IPINTERFACE_ROW {
            Family: AF_INET,
            ..Default::default()
        };
        row.InterfaceLuid.Value = luid_value;
        let status = unsafe { GetIpInterfaceEntry(&mut row) };
        if status == NO_ERROR { row.Metric } else { 0 }
    }

    fn collect_ipv4_addrs_for_luid(target_luid: u64) -> Vec<[u8; 4]> {
        let mut table_ptr: *mut MIB_UNICASTIPADDRESS_TABLE = ptr::null_mut();
        let status = unsafe { GetUnicastIpAddressTable(AF_INET, &mut table_ptr) };
        if status != NO_ERROR || table_ptr.is_null() {
            return Vec::new();
        }
        let mut addrs = Vec::new();
        unsafe {
            let count = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), count);
            for row in rows {
                if row.InterfaceLuid.Value != target_luid {
                    continue;
                }
                if let Some(octets) = ipv4_octets_from_sockaddr(&row.Address)
                    && !is_non_routable_host_v4(octets)
                {
                    addrs.push(octets);
                }
            }
            FreeMibTable(table_ptr.cast());
        }
        addrs.sort_unstable();
        addrs.dedup();
        addrs
    }

    fn capture_upstream_snapshot() -> UpstreamSnapshot {
        let mut table_ptr: *mut MIB_IPFORWARD_TABLE2 = ptr::null_mut();
        let status = unsafe { GetIpForwardTable2(AF_INET, &mut table_ptr) };
        if status != NO_ERROR || table_ptr.is_null() {
            return UpstreamSnapshot::default();
        }

        let mut best: Option<(u32, u64, [u8; 4])> = None;
        unsafe {
            let count = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), count);
            for row in rows {
                if row.DestinationPrefix.PrefixLength != 0 || row.Loopback {
                    continue;
                }
                let Some(next_hop) = ipv4_octets_from_sockaddr(&row.NextHop) else {
                    continue;
                };
                if is_fakeip_v4(next_hop) {
                    continue;
                }
                let luid = row.InterfaceLuid.Value;
                if luid == 0 || !is_physical_up_interface(luid) {
                    continue;
                }
                let eff_metric = row.Metric.saturating_add(interface_ipv4_metric(luid));
                let is_better = match best {
                    None => true,
                    Some((best_metric, best_luid, best_gw)) => {
                        (eff_metric, luid, next_hop) < (best_metric, best_luid, best_gw)
                    }
                };
                if is_better {
                    best = Some((eff_metric, luid, next_hop));
                }
            }
            FreeMibTable(table_ptr.cast());
        }

        match best {
            Some((_, luid, gw)) => UpstreamSnapshot {
                primary_luid: Some(luid),
                primary_gateway: Some(gw),
                primary_addrs: collect_ipv4_addrs_for_luid(luid),
            },
            None => UpstreamSnapshot::default(),
        }
    }

    fn decide_heal_action(
        reason_mask: u32,
        prev_snapshot: &UpstreamSnapshot,
        current_snapshot: &UpstreamSnapshot,
    ) -> HealAction {
        if reason_mask & REASON_POWER_RESUME != 0 {
            return HealAction::PowerResume;
        }
        if reason_mask & REASON_NETWORK_CHANGE == 0 {
            return HealAction::Skip;
        }
        if !current_snapshot.is_online() || current_snapshot == prev_snapshot {
            return HealAction::Skip;
        }
        HealAction::NetworkSwitch
    }

    #[derive(Default)]
    struct HealSchedule {
        baseline: UpstreamSnapshot,
        last_heal: Option<Instant>,
        recheck: Option<Instant>,
    }

    impl HealSchedule {
        fn observe(
            &mut self,
            now: Instant,
            reasons: u32,
            current: UpstreamSnapshot,
            last_core_update: Option<Instant>,
        ) -> HealAction {
            self.recheck = None;
            let action = decide_heal_action(reasons, &self.baseline, &current);
            // A disconnect invalidates the baseline even when the same Wi-Fi returns.
            if !current.is_online() {
                self.baseline = UpstreamSnapshot::default();
            }
            if action == HealAction::Skip {
                return action;
            }
            let cooldown = self.last_heal.map(|last| last + MIN_HEAL_COOLDOWN);
            let grace = last_core_update
                .filter(|_| action == HealAction::NetworkSwitch)
                .map(|updated| updated + POST_CORE_UPDATE_GRACE);
            if let Some(until) = cooldown.max(grace).filter(|until| *until > now) {
                // Keep the last handled route for the comparison when the timer fires.
                self.recheck = Some(until);
                return HealAction::Skip;
            }
            self.last_heal = Some(now);
            if !current.is_online() {
                self.recheck = Some(now + MIN_HEAL_COOLDOWN);
            }
            self.baseline = current;
            action
        }
    }

    async fn next_heal_reasons(trigger: &Notify, pending: &AtomicU32, recheck: Option<Instant>) -> u32 {
        // A timer only rechecks the route. Replaying a power notification would close sockets twice.
        let mut reasons = if recheck.is_some() { REASON_NETWORK_CHANGE } else { 0 };
        let mut due = recheck;
        let mut limit = recheck;
        loop {
            if let Some(deadline) = due {
                tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(deadline) => return reasons | pending.swap(0, Ordering::AcqRel),
                    _ = trigger.notified() => {}
                }
            } else {
                trigger.notified().await;
            }
            let incoming = pending.swap(0, Ordering::AcqRel);
            if incoming != 0 {
                reasons |= incoming;
                if recheck.is_some() && incoming & REASON_POWER_RESUME == 0 {
                    continue;
                }
                let now = Instant::now();
                let latest = *limit.get_or_insert_with(|| now + MIN_HEAL_COOLDOWN);
                due = Some(latest.min(now + DEBOUNCE_WINDOW));
            }
        }
    }

    fn enqueue_heal(reason_bit: u32) {
        PENDING_REASONS.fetch_or(reason_bit, Ordering::AcqRel);
        TRIGGER_NOTIFY.notify_one();
    }

    unsafe extern "system" fn route_change_cb(
        _caller_context: *const c_void,
        row: *const MIB_IPFORWARD_ROW2,
        _notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        if let Some(route) = unsafe { row.as_ref() } {
            // Only react to default IPv4 route (0.0.0.0/0) updates, ignoring TUN Fake-IP routes.
            if route.DestinationPrefix.PrefixLength != 0 {
                return;
            }
            if let Some(next_hop) = unsafe { ipv4_octets_from_sockaddr(&route.NextHop) }
                && is_fakeip_v4(next_hop)
            {
                return;
            }
        }
        enqueue_heal(REASON_NETWORK_CHANGE);
    }

    unsafe extern "system" fn unicast_addr_change_cb(
        _caller_context: *const c_void,
        row: *const MIB_UNICASTIPADDRESS_ROW,
        notification_type: MIB_NOTIFICATION_TYPE,
    ) {
        // Ignore harmless MibParameterNotification refreshes (e.g. DHCP lease lifetime ticks).
        if notification_type != MibAddInstance && notification_type != MibDeleteInstance {
            return;
        }
        if let Some(addr_row) = unsafe { row.as_ref() }
            && let Some(octets) = unsafe { ipv4_octets_from_sockaddr(&addr_row.Address) }
            && is_non_routable_host_v4(octets)
        {
            return;
        }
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

        let mut route_handle: HANDLE = ptr::null_mut();
        let route_status = unsafe {
            NotifyRouteChange2(
                AF_INET,
                Some(route_change_cb),
                ptr::null(),
                false,
                &mut route_handle,
            )
        };
        if route_status != NO_ERROR {
            logging!(
                warn,
                Type::Core,
                "[NetworkWatch] NotifyRouteChange2 failed with Win32 error {route_status}"
            );
            route_handle = ptr::null_mut();
        }

        let mut addr_handle: HANDLE = ptr::null_mut();
        let addr_status = unsafe {
            NotifyUnicastIpAddressChange(
                AF_INET,
                Some(unicast_addr_change_cb),
                ptr::null(),
                false,
                &mut addr_handle,
            )
        };
        if addr_status != NO_ERROR {
            logging!(
                warn,
                Type::Core,
                "[NetworkWatch] NotifyUnicastIpAddressChange failed with Win32 error {addr_status}"
            );
            addr_handle = ptr::null_mut();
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

        if route_handle.is_null() && addr_handle.is_null() && power_handle == 0 {
            return;
        }

        *guard_slot = Some(WindowsWatchGuard {
            route_handle,
            addr_handle,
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
            "[NetworkWatch] Windows route & sleep/resume self-healing watcher armed"
        );
    }

    async fn heal_worker_loop() {
        let mut schedule = HealSchedule {
            baseline: capture_upstream_snapshot(),
            ..HealSchedule::default()
        };

        loop {
            let reasons = next_heal_reasons(&TRIGGER_NOTIFY, &PENDING_REASONS, schedule.recheck.take()).await;
            if Handle::global().is_exiting() {
                break;
            }

            let manager = CoreManager::global();
            if matches!(*manager.get_running_mode(), RunningMode::NotRunning)
                || manager.current_core_readiness_generation().is_none()
            {
                continue;
            }

            let action = schedule.observe(
                Instant::now(),
                reasons,
                capture_upstream_snapshot(),
                manager.get_last_update().map(|ts| Instant::from_std(*ts)),
            );
            if action != HealAction::Skip {
                perform_self_heal(format_reasons(reasons), action).await;
            }
        }
    }

    async fn perform_self_heal(reason: &'static str, action: HealAction) {
        let mihomo = Handle::mihomo();

        // Keep Mihomo's in-memory Fake-IP mapping table intact so active browsers (e.g. Chrome)
        // never hit dangling/reassigned 198.18.x.x entries. Flushing real DNS + closing stale
        // sockets forces fresh upstream resolution over the new gateway without breaking Fake-IP.
        let (dns_res, close_res) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(3), mihomo.flush_dns()),
            tokio::time::timeout(Duration::from_secs(3), mihomo.close_all_connections()),
        );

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
            "[NetworkWatch] Self-heal completed (reason={reason}, action={action:?}): dns={dns_ok}, close_conns={close_ok}, sysproxy_reapplied={proxy_reapplied}"
        );
    }

    #[cfg(test)]
    mod tests {
        use super::{
            HealAction, HealSchedule, IF_TYPE_PROP_VIRTUAL, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL,
            MIN_HEAL_COOLDOWN, POST_CORE_UPDATE_GRACE, REASON_NETWORK_CHANGE, REASON_POWER_RESUME, UpstreamSnapshot,
            decide_heal_action, format_reasons, is_fakeip_v4, is_ignored_interface_metadata, is_non_routable_host_v4,
            next_heal_reasons,
        };
        use std::{sync::atomic::AtomicU32, time::Duration};
        use tokio::{sync::Notify, time::Instant};

        fn wifi_snapshot(gw: [u8; 4], ip: [u8; 4]) -> UpstreamSnapshot {
            UpstreamSnapshot {
                primary_luid: Some(0x1000_0008),
                primary_gateway: Some(gw),
                primary_addrs: vec![ip],
            }
        }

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
        fn filters_virtual_and_tun_interfaces_and_fakeip_ranges() {
            assert!(is_fakeip_v4([198, 18, 0, 2]));
            assert!(is_fakeip_v4([198, 19, 255, 254]));
            assert!(!is_fakeip_v4([10, 31, 255, 254]));

            assert!(is_non_routable_host_v4([127, 0, 0, 1]));
            assert!(is_non_routable_host_v4([169, 254, 1, 1]));
            assert!(is_non_routable_host_v4([198, 18, 0, 1]));
            assert!(!is_non_routable_host_v4([10, 31, 10, 25]));
            assert!(!is_non_routable_host_v4([192, 168, 1, 100]));

            assert!(is_ignored_interface_metadata(IF_TYPE_SOFTWARE_LOOPBACK, "Loopback", ""));
            assert!(is_ignored_interface_metadata(IF_TYPE_TUNNEL, "Teredo", ""));
            assert!(is_ignored_interface_metadata(IF_TYPE_PROP_VIRTUAL, "Mihomo", "Meta Tunnel"));
            assert!(is_ignored_interface_metadata(6, "Radmin VPN", "Famatech Radmin VPN Ethernet Adapter"));
            assert!(is_ignored_interface_metadata(6, "Mihomo", "Wintun Userspace Tunnel"));
            assert!(!is_ignored_interface_metadata(71, "WLAN", "MediaTek Wi-Fi 7 MT7925 Wireless LAN Card"));
            assert!(!is_ignored_interface_metadata(6, "以太网", "Realtek Gaming 2.5GbE Family Controller"));
        }

        #[test]
        fn decide_heal_action_suppresses_spurious_events_and_heals_real_switches() {
            let campus_wifi = wifi_snapshot([10, 31, 255, 254], [10, 31, 10, 25]);
            let home_wifi = wifi_snapshot([192, 168, 31, 1], [192, 168, 31, 88]);
            let ethernet = UpstreamSnapshot {
                primary_luid: Some(0x2000_0011),
                primary_gateway: Some([10, 31, 255, 254]),
                primary_addrs: vec![[10, 31, 10, 99]],
            };
            let offline = UpstreamSnapshot::default();

            // Spurious OS event (HostNameChanged / IPv6 RA / virtual adapter tick): same snapshot -> Skip!
            assert_eq!(
                decide_heal_action(REASON_NETWORK_CHANGE, &campus_wifi, &campus_wifi),
                HealAction::Skip
            );

            // Going offline -> Skip (update snapshot so coming back online triggers heal)
            assert_eq!(
                decide_heal_action(REASON_NETWORK_CHANGE, &campus_wifi, &offline),
                HealAction::Skip
            );

            // Reconnecting after disconnect -> NetworkSwitch
            assert_eq!(
                decide_heal_action(REASON_NETWORK_CHANGE, &offline, &campus_wifi),
                HealAction::NetworkSwitch
            );

            // Switching Wi-Fi / gateway -> NetworkSwitch
            assert_eq!(
                decide_heal_action(REASON_NETWORK_CHANGE, &campus_wifi, &home_wifi),
                HealAction::NetworkSwitch
            );

            // Plugging in Ethernet (different interface LUID) -> NetworkSwitch
            assert_eq!(
                decide_heal_action(REASON_NETWORK_CHANGE, &campus_wifi, &ethernet),
                HealAction::NetworkSwitch
            );

            // Power resume ALWAYS heals even if Wi-Fi gateway looks identical
            assert_eq!(
                decide_heal_action(REASON_POWER_RESUME, &campus_wifi, &campus_wifi),
                HealAction::PowerResume
            );
            assert_eq!(
                decide_heal_action(REASON_POWER_RESUME | REASON_NETWORK_CHANGE, &campus_wifi, &campus_wifi),
                HealAction::PowerResume
            );
        }

        #[test]
        fn a_real_route_change_waits_for_grace_but_resume_bypasses_it() {
            let base = Instant::now();
            let mut schedule = HealSchedule::default();
            let wifi = wifi_snapshot([192, 168, 1, 1], [192, 168, 1, 10]);
            let after_update = base + POST_CORE_UPDATE_GRACE - Duration::from_millis(500);
            assert_eq!(
                schedule.observe(after_update, REASON_NETWORK_CHANGE, wifi.clone(), Some(base)),
                HealAction::Skip
            );
            assert_eq!(schedule.recheck, Some(base + POST_CORE_UPDATE_GRACE));
            assert_eq!(
                schedule.observe(after_update, REASON_POWER_RESUME, wifi.clone(), Some(base)),
                HealAction::PowerResume
            );
            assert_eq!(
                schedule.observe(after_update, REASON_POWER_RESUME, wifi, None),
                HealAction::Skip
            );
            assert_eq!(schedule.recheck, Some(after_update + MIN_HEAL_COOLDOWN));
        }

        #[tokio::test(start_paused = true)]
        async fn late_wifi_is_healed_once_at_the_deadline_without_another_notification() {
            let mut schedule = HealSchedule::default();
            let resume = Instant::now();
            let initial = wifi_snapshot([10, 0, 0, 1], [10, 0, 0, 2]);
            let final_route = wifi_snapshot([192, 168, 1, 1], [192, 168, 1, 10]);
            assert_eq!(
                schedule.observe(resume, REASON_POWER_RESUME, UpstreamSnapshot::default(), None),
                HealAction::PowerResume
            );
            tokio::time::advance(Duration::from_secs(4)).await;
            assert_eq!(
                schedule.observe(Instant::now(), REASON_NETWORK_CHANGE, initial, None),
                HealAction::Skip
            );
            let trigger = Notify::new();
            let pending = AtomicU32::new(0);
            let reasons = next_heal_reasons(&trigger, &pending, schedule.recheck.take()).await;
            assert_eq!(Instant::now(), resume + MIN_HEAL_COOLDOWN);
            assert_eq!(
                schedule.observe(Instant::now(), reasons, final_route.clone(), None),
                HealAction::NetworkSwitch
            );
            tokio::time::advance(Duration::from_millis(2500)).await;
            assert_eq!(
                schedule.observe(Instant::now(), REASON_NETWORK_CHANGE, final_route, None),
                HealAction::Skip
            );
            assert_eq!(schedule.recheck, None);
        }

        #[test]
        fn live_upstream_snapshot_excludes_tun_fakeip() {
            let snap = super::capture_upstream_snapshot();
            if let Some(gw) = snap.primary_gateway {
                assert!(!is_fakeip_v4(gw), "captured TUN Fake-IP gateway: {gw:?}");
            }
            for addr in &snap.primary_addrs {
                assert!(!is_non_routable_host_v4(*addr), "captured non-routable addr: {addr:?}");
            }
            println!("Live upstream snapshot verified: {snap:?}");
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos_impl::{is_armed, start};

#[cfg(target_os = "windows")]
pub use windows_impl::start;
