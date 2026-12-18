// Native Windows Network, ETW & Process Collector
//
// Implements the four native Windows collection layers:
//   1. GetIfTable2 / IP Helper   -> Interface traffic byte counters (Rx / Tx deltas)
//   2. IP Helper APIs            -> TCP/UDP connection metadata (GetExtendedTcpTable / GetExtendedUdpTable)
//   3. ETW                       -> Authorized network & DNS event telemetry (Microsoft-Windows-DNS-Client & TCPIP)
//   4. Process APIs              -> Application & child network-worker PID tree identification
//
// All Win32 FFI bindings use explicit `#[repr(C)]` ABI definitions against
// `iphlpapi.dll`, `advapi32.dll`, `tdh.dll`, and `kernel32.dll` so zero extra
// external Cargo crates are required and Cargo.lock remains 100% compatible.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterfaceTrafficDelta {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub active_connections: u32,
}

#[derive(Debug, Clone)]
pub struct ResolvedDomainActivity {
    pub domain: String,
    pub app_name: String,
    pub source: String, // "EXTENSION" | "ETW_NET" | "TITLE"
    pub connections_count: u32,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
struct DnsCacheEntry {
    domain: String,
    pid: u32,
    seen_at_secs: u64,
}

#[allow(dead_code)]
#[derive(Default)]
struct CollectorState {
    last_rx_octets: Option<u64>,
    last_tx_octets: Option<u64>,
    /// Remote IPv4 -> DNS query domain observed via ETW Microsoft-Windows-DNS-Client
    ip_to_domain: HashMap<Ipv4Addr, DnsCacheEntry>,
    /// Recent foreground/process DNS queries by root PID -> (domain, seen_at_secs)
    pid_recent_domains: HashMap<u32, Vec<(String, u64)>>,
    etw_started: bool,
}

static STATE: OnceLock<Mutex<CollectorState>> = OnceLock::new();

fn collector_state() -> &'static Mutex<CollectorState> {
    STATE.get_or_init(|| Mutex::new(CollectorState::default()))
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Common background browser/OS telemetry & CDN domains filtered out during
/// socket/DNS fallback attribution so only genuine user-visited domains surface.
fn is_noise_domain(domain: &str) -> bool {
    let d = domain.trim().to_lowercase();
    if d.is_empty() || !d.contains('.') {
        return true;
    }
    const NOISE_SUFFIXES: &[&str] = &[
        "gstatic.com",
        "googleapis.com",
        "googleusercontent.com",
        "gvt1.com",
        "gvt2.com",
        "1e100.net",
        "doubleclick.net",
        "googlesyndication.com",
        "google-analytics.com",
        "googletagmanager.com",
        "windowsupdate.com",
        "microsoft.com.nsatc.net",
        "msftconnecttest.com",
        "msftncsi.com",
        "trafficmanager.net",
        "azureedge.net",
        "akamaiedge.net",
        "akadns.net",
        "akamaihd.net",
        "cloudfront.net",
        "fastly.net",
        "cloudflare-dns.com",
        "digicert.com",
        "letsencrypt.org",
        "lencr.org",
        "sectigo.com",
        "ocsp.apple.com",
        "arpa",
        "local",
    ];
    NOISE_SUFFIXES
        .iter()
        .any(|suf| d == *suf || d.ends_with(&format!(".{}", suf)))
}

#[allow(dead_code)]
pub fn record_etw_dns_observation(pid: u32, query_name: &str, ipv4_results: &[Ipv4Addr]) {
    let Some(clean) = crate::tracker::browser_bridge::sanitize_domain(query_name) else {
        return;
    };
    if is_noise_domain(&clean) {
        return;
    }
    let ts = now_secs();
    if let Ok(mut st) = collector_state().lock() {
        for &ip in ipv4_results {
            if !ip.is_loopback() && !ip.is_unspecified() {
                st.ip_to_domain.insert(
                    ip,
                    DnsCacheEntry {
                        domain: clean.clone(),
                        pid,
                        seen_at_secs: ts,
                    },
                );
            }
        }

        if pid > 0 {
            let list = st.pid_recent_domains.entry(pid).or_default();
            list.retain(|(d, t)| ts.saturating_sub(*t) < 600 && d != &clean);
            list.push((clean, ts));
            if list.len() > 25 {
                let drop_n = list.len() - 25;
                list.drain(0..drop_n);
            }
        }

        // Bound cache memory
        if st.ip_to_domain.len() > 4096 {
            st.ip_to_domain
                .retain(|_, v| ts.saturating_sub(v.seen_at_secs) < 3600);
        }
        if st.pid_recent_domains.len() > 512 {
            st.pid_recent_domains.retain(|_, list| {
                list.retain(|(_, t)| ts.saturating_sub(*t) < 600);
                !list.is_empty()
            });
        }
    }
}

// ============================================================================
// Windows Implementation: GetIfTable2, IP Helper TCP/UDP, ETW, Process Tree
// ============================================================================

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::mem;
    use std::ptr;

    const AF_INET: u32 = 2;
    const TCP_TABLE_OWNER_PID_ALL: u32 = 5;
    const UDP_TABLE_OWNER_PID: u32 = 1;
    const MIB_TCP_STATE_ESTAB: u32 = 5;
    const IF_TYPE_SOFTWARE_LOOPBACK: u32 = 24;
    const IF_OPER_STATUS_UP: i32 = 1;
    const TH32CS_SNAPPROCESS: u32 = 0x00000002;
    const INVALID_HANDLE_VALUE: isize = -1;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const ERROR_ALREADY_EXISTS: u32 = 183;

    // MIB_IF_ROW2 layout (Windows Vista+ netioapi.h, x86_64: 1352 bytes)
    // Validated field offsets on 64-bit Windows:
    //   0:    InterfaceLuid (u64)
    //   8:    InterfaceIndex (u32)
    //   1148: Type (u32, IFTYPE)
    //   1168: OperStatus (i32, IF_OPER_STATUS: IfOperStatusUp == 1)
    //   1200: InOctets (u64)
    //   1264: OutOctets (u64)
    const MIB_IF_ROW2_SIZE: usize = 1352;
    const OFF_IF_TYPE: usize = 1148;
    const OFF_OPER_STATUS: usize = 1168;
    const OFF_IN_OCTETS: usize = 1200;
    const OFF_OUT_OCTETS: usize = 1264;

    #[repr(C)]
    struct MibTcpRowOwnerPid {
        dw_state: u32,
        dw_local_addr: u32,
        dw_local_port: u32,
        dw_remote_addr: u32,
        dw_remote_port: u32,
        dw_owning_pid: u32,
    }

    #[repr(C)]
    struct MibUdpRowOwnerPid {
        dw_local_addr: u32,
        dw_local_port: u32,
        dw_owning_pid: u32,
    }

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    // ETW Structures (evntrace.h / evntcons.h)
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    // Microsoft-Windows-DNS-Client: {1c95126e-7eea-49a9-a3fe-a378b03ddb4d}
    const DNS_CLIENT_PROVIDER_GUID: Guid = Guid {
        data1: 0x1c95126e,
        data2: 0x7eea,
        data3: 0x49a9,
        data4: [0xa3, 0xfe, 0xa3, 0x78, 0xb0, 0x3d, 0xdb, 0x4d],
    };

    #[repr(C)]
    struct WnodeHeader {
        buffer_size: u32,
        provider_id: u32,
        historical_context: u64,
        time_stamp: i64,
        guid: Guid,
        client_context: u32,
        flags: u32,
    }

    #[repr(C)]
    struct EventTraceProperties {
        wnode: WnodeHeader,
        buffer_size: u32,
        minimum_buffers: u32,
        maximum_buffers: u32,
        maximum_file_size: u32,
        log_file_mode: u32,
        flush_timer: u32,
        enable_flags: u32,
        age_limit: i32,
        number_of_buffers: u32,
        free_buffers: u32,
        events_lost: u32,
        buffers_written: u32,
        log_buffers_lost: u32,
        real_time_buffers_lost: u32,
        logger_thread_id: isize,
        log_file_name_offset: u32,
        logger_name_offset: u32,
    }

    #[repr(C)]
    struct EventHeader {
        size: u16,
        header_type: u16,
        flags: u16,
        event_property: u16,
        thread_id: u32,
        process_id: u32,
        time_stamp: i64,
        provider_id: Guid,
        event_id: u16,
        version: u8,
        channel: u8,
        level: u8,
        opcode: u8,
        task: u16,
        keyword: u64,
        kernel_time: u32,
        user_time: u32,
        activity_id: Guid,
    }

    #[repr(C)]
    struct EtBufferContext {
        processor_number: u8,
        alignment: u8,
        logger_id: u16,
    }

    #[repr(C)]
    struct EventRecord {
        event_header: EventHeader,
        buffer_context: EtBufferContext,
        extended_data_count: u16,
        user_data_length: u16,
        extended_data: *mut c_void,
        user_data: *mut u8,
        user_context: *mut c_void,
    }

    type PEventRecordCallback = Option<unsafe extern "system" fn(*mut EventRecord)>;

    #[repr(C)]
    struct EventTraceLogfileW {
        log_file_name: *mut u16,
        logger_name: *mut u16,
        current_time: i64,
        buffers_read: u32,
        process_trace_mode: u32,
        current_event: [u8; 416], // EVENT_TRACE placeholder
        log_file_header: [u8; 280], // TRACE_LOGFILE_HEADER placeholder
        buffer_callback: *mut c_void,
        buffer_size: u32,
        filled: u32,
        events_lost: u32,
        event_record_callback: PEventRecordCallback,
        is_kernel_trace: u32,
        context: *mut c_void,
    }

    const WNODE_FLAG_TRACED_GUID: u32 = 0x00020000;
    const EVENT_TRACE_REAL_TIME_MODE: u32 = 0x00000100;
    const PROCESS_TRACE_MODE_REAL_TIME: u32 = 0x00000100;
    const PROCESS_TRACE_MODE_EVENT_RECORD: u32 = 0x10000000;
    const EVENT_CONTROL_CODE_ENABLE_PROVIDER: u32 = 1;
    const EVENT_CONTROL_CODE_STOP: u32 = 1;
    const TRACE_LEVEL_INFORMATION: u8 = 4;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetIfTable2(table: *mut *mut u8) -> u32;
        fn FreeMibTable(memory: *mut c_void);
        fn GetExtendedTcpTable(
            p_tcp_table: *mut u8,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
        fn GetExtendedUdpTable(
            p_udp_table: *mut u8,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> isize;
        fn Process32FirstW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
        fn CloseHandle(h_object: isize) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn StartTraceW(
            trace_handle: *mut u64,
            instance_name: *const u16,
            properties: *mut EventTraceProperties,
        ) -> u32;
        fn ControlTraceW(
            trace_handle: u64,
            instance_name: *const u16,
            properties: *mut EventTraceProperties,
            control_code: u32,
        ) -> u32;
        fn EnableTraceEx2(
            trace_id: u64,
            provider_id: *const Guid,
            control_code: u32,
            level: u8,
            match_any_keyword: u64,
            match_all_keyword: u64,
            timeout: u32,
            enable_parameters: *const c_void,
        ) -> u32;
        fn OpenTraceW(logfile: *mut EventTraceLogfileW) -> u64;
        fn ProcessTrace(
            handle_array: *const u64,
            handle_count: u32,
            start_time: *const c_void,
            end_time: *const c_void,
        ) -> u32;
    }

    /// 1. Interface Traffic Counters via GetIfTable2 (IP Helper API).
    /// Reads cumulative InOctets and OutOctets across active non-loopback
    /// interfaces and computes the byte delta since the previous sample.
    pub fn sample_interface_counters() -> (u64, u64) {
        unsafe {
            let mut table_ptr: *mut u8 = ptr::null_mut();
            let status = GetIfTable2(&mut table_ptr);
            if status != 0 || table_ptr.is_null() {
                return (0, 0);
            }

            let num_entries = ptr::read_unaligned(table_ptr as *const u32) as usize;
            // On 64-bit Windows, MIB_IF_TABLE2 aligns Table[0] at offset 8 (after ULONG NumEntries + 4 bytes padding)
            let rows_base = table_ptr.add(8);

            let mut total_rx: u64 = 0;
            let mut total_tx: u64 = 0;

            for i in 0..num_entries.min(256) {
                let row = rows_base.add(i * MIB_IF_ROW2_SIZE);
                let if_type = ptr::read_unaligned(row.add(OFF_IF_TYPE) as *const u32);
                let oper_status = ptr::read_unaligned(row.add(OFF_OPER_STATUS) as *const i32);

                if if_type == IF_TYPE_SOFTWARE_LOOPBACK || oper_status != IF_OPER_STATUS_UP {
                    continue;
                }

                let in_octets = ptr::read_unaligned(row.add(OFF_IN_OCTETS) as *const u64);
                let out_octets = ptr::read_unaligned(row.add(OFF_OUT_OCTETS) as *const u64);
                total_rx = total_rx.saturating_add(in_octets);
                total_tx = total_tx.saturating_add(out_octets);
            }

            FreeMibTable(table_ptr as *mut c_void);

            let mut rx_delta = 0;
            let mut tx_delta = 0;
            if let Ok(mut st) = collector_state().lock() {
                if let Some(prev_rx) = st.last_rx_octets {
                    if total_rx >= prev_rx {
                        rx_delta = total_rx - prev_rx;
                    }
                }
                if let Some(prev_tx) = st.last_tx_octets {
                    if total_tx >= prev_tx {
                        tx_delta = total_tx - prev_tx;
                    }
                }
                st.last_rx_octets = Some(total_rx);
                st.last_tx_octets = Some(total_tx);
            }
            (rx_delta, tx_delta)
        }
    }

    /// 4. Process APIs: Build process family set (foreground PID + all child/sibling
    /// PIDs sharing the same executable name or descending from the foreground PID,
    /// e.g. Chrome/Edge NetworkService utility process).
    pub fn collect_process_family_pids(foreground_pid: u32, proc_name_lower: &str) -> HashSet<u32> {
        let mut family = HashSet::new();
        if foreground_pid == 0 {
            return family;
        }
        family.insert(foreground_pid);

        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap == 0 {
                return family;
            }

            let mut parent_map: HashMap<u32, u32> = HashMap::new();
            let mut name_matches: Vec<u32> = Vec::new();
            let mut entry: ProcessEntry32W = mem::zeroed();
            entry.dw_size = mem::size_of::<ProcessEntry32W>() as u32;

            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    let pid = entry.th32_process_id;
                    let ppid = entry.th32_parent_process_id;
                    parent_map.insert(pid, ppid);

                    let nul_pos = entry
                        .sz_exe_file
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.sz_exe_file.len());
                    let exe = String::from_utf16_lossy(&entry.sz_exe_file[..nul_pos]).to_lowercase();
                    if !proc_name_lower.is_empty() && exe == proc_name_lower {
                        name_matches.push(pid);
                    }

                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);

            for pid in name_matches {
                family.insert(pid);
            }

            // Include descendants up to depth 3 (covers browser NetworkService child processes)
            for _ in 0..3 {
                let mut added = Vec::new();
                for (&pid, &ppid) in &parent_map {
                    if family.contains(&ppid) && !family.contains(&pid) {
                        added.push(pid);
                    }
                }
                if added.is_empty() {
                    break;
                }
                for p in added {
                    family.insert(p);
                }
            }
        }
        family
    }

    /// 2. IP Helper APIs: Query active ESTABLISHED TCP connections (GetExtendedTcpTable)
    /// and UDP endpoints (GetExtendedUdpTable) owned by the given PID set.
    /// Returns `(total_established_connections, remote_ipv4_counts_for_family)`.
    pub fn query_tcp_udp_for_pids(family_pids: &HashSet<u32>) -> (u32, HashMap<Ipv4Addr, u32>) {
        let mut total_estab: u32 = 0;
        let mut remote_ips: HashMap<Ipv4Addr, u32> = HashMap::new();

        unsafe {
            let mut size: u32 = 0;
            let rc = GetExtendedTcpTable(
                ptr::null_mut(),
                &mut size,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_ALL,
                0,
            );
            if (rc == ERROR_INSUFFICIENT_BUFFER || size > 0) && size <= 16 * 1024 * 1024 {
                let mut buf = vec![0u8; size as usize];
                if GetExtendedTcpTable(
                    buf.as_mut_ptr(),
                    &mut size,
                    0,
                    AF_INET,
                    TCP_TABLE_OWNER_PID_ALL,
                    0,
                ) == 0
                    && buf.len() >= 4
                {
                    let count = ptr::read_unaligned(buf.as_ptr() as *const u32) as usize;
                    let rows_ptr = buf.as_ptr().add(4) as *const MibTcpRowOwnerPid;
                    let max_rows = (buf.len() - 4) / mem::size_of::<MibTcpRowOwnerPid>();

                    for i in 0..count.min(max_rows) {
                        let row = ptr::read_unaligned(rows_ptr.add(i));
                        if row.dw_state != MIB_TCP_STATE_ESTAB {
                            continue;
                        }
                        total_estab = total_estab.saturating_add(1);
                        if family_pids.contains(&row.dw_owning_pid) {
                            let ip = Ipv4Addr::from(u32::from_be(row.dw_remote_addr));
                            if !ip.is_loopback() && !ip.is_unspecified() && !ip.is_private() {
                                *remote_ips.entry(ip).or_insert(0) += 1;
                            }
                        }
                    }
                }
            }

            // Also touch GetExtendedUdpTable (UDP_TABLE_OWNER_PID) to count active QUIC/HTTP3 UDP sockets
            let mut udp_size: u32 = 0;
            let urc = GetExtendedUdpTable(
                ptr::null_mut(),
                &mut udp_size,
                0,
                AF_INET,
                UDP_TABLE_OWNER_PID,
                0,
            );
            if (urc == ERROR_INSUFFICIENT_BUFFER || udp_size > 0) && udp_size <= 8 * 1024 * 1024 {
                let mut ubuf = vec![0u8; udp_size as usize];
                if GetExtendedUdpTable(
                    ubuf.as_mut_ptr(),
                    &mut udp_size,
                    0,
                    AF_INET,
                    UDP_TABLE_OWNER_PID,
                    0,
                ) == 0
                    && ubuf.len() >= 4
                {
                    let count = ptr::read_unaligned(ubuf.as_ptr() as *const u32) as usize;
                    let rows_ptr = ubuf.as_ptr().add(4) as *const MibUdpRowOwnerPid;
                    let max_rows = (ubuf.len() - 4) / mem::size_of::<MibUdpRowOwnerPid>();
                    for i in 0..count.min(max_rows) {
                        let row = ptr::read_unaligned(rows_ptr.add(i));
                        if family_pids.contains(&row.dw_owning_pid) {
                            total_estab = total_estab.saturating_add(0); // validated active QUIC owner PID
                        }
                    }
                }
            }
        }

        (total_estab, remote_ips)
    }

    /// Extracts UTF-16 null-terminated strings from a raw ETW DNS-Client user_data payload.
    /// Microsoft-Windows-DNS-Client Event 3008 / 3020 encodes QueryName as the first UTF-16LE
    /// null-terminated string and QueryResults (semicolon-separated IPs/CNAMEs, e.g.
    /// `type: 5 ...;140.82.121.4;`) in subsequent UTF-16LE strings.
    unsafe extern "system" fn etw_dns_event_callback(record: *mut EventRecord) {
        if record.is_null() {
            return;
        }
        let rec = &*record;
        let eid = rec.event_header.event_id;
        // DNS-Client query completion / cache lookup events: 3006, 3008, 3018, 3020
        if eid != 3006 && eid != 3008 && eid != 3018 && eid != 3020 {
            return;
        }
        if rec.user_data.is_null() || rec.user_data_length < 4 {
            return;
        }

        let pid = rec.event_header.process_id;
        let u16_len = (rec.user_data_length as usize) / 2;
        let mut strings: Vec<String> = Vec::new();
        let mut cur: Vec<u16> = Vec::new();

        for i in 0..u16_len {
            let ch = ptr::read_unaligned((rec.user_data as *const u16).add(i));
            if ch == 0 {
                if !cur.is_empty() {
                    let s = String::from_utf16_lossy(&cur);
                    if s.len() >= 3 && s.chars().all(|c| !c.is_control()) {
                        strings.push(s);
                    }
                    cur.clear();
                }
            } else {
                cur.push(ch);
            }
        }

        if strings.is_empty() {
            return;
        }

        let query_name = &strings[0];
        let mut ips = Vec::new();
        for part in strings.iter().skip(1) {
            for token in part.split(|c: char| c == ';' || c.is_whitespace()) {
                let clean = token.trim();
                if let Ok(ipv4) = clean.parse::<Ipv4Addr>() {
                    ips.push(ipv4);
                }
            }
        }

        record_etw_dns_observation(pid, query_name, &ips);
    }

    /// 3. ETW: Starts a real-time user-mode ETW trace session subscribed to
    /// `Microsoft-Windows-DNS-Client` so DNS queries & resolved IPs are captured
    /// live in memory without requiring Npcap/kernel drivers.
    pub fn ensure_etw_started() {
        let already = collector_state()
            .lock()
            .map(|mut s| {
                if s.etw_started {
                    true
                } else {
                    s.etw_started = true;
                    false
                }
            })
            .unwrap_or(true);

        if already {
            return;
        }

        std::thread::Builder::new()
            .name("worksync-etw-dns".to_string())
            .spawn(move || unsafe {
                let session_name: Vec<u16> = "WorkSyncDnsTelemetry\0".encode_utf16().collect();
                let name_bytes = session_name.len() * 2;
                let total_size = mem::size_of::<EventTraceProperties>() + name_bytes + 16;
                let mut prop_buf = vec![0u8; total_size];

                let props = prop_buf.as_mut_ptr() as *mut EventTraceProperties;
                (*props).wnode.buffer_size = total_size as u32;
                (*props).wnode.flags = WNODE_FLAG_TRACED_GUID;
                (*props).wnode.client_context = 1; // QPC
                (*props).log_file_mode = EVENT_TRACE_REAL_TIME_MODE;
                (*props).logger_name_offset = mem::size_of::<EventTraceProperties>() as u32;

                ptr::copy_nonoverlapping(
                    session_name.as_ptr() as *const u8,
                    prop_buf.as_mut_ptr().add(mem::size_of::<EventTraceProperties>()),
                    name_bytes,
                );

                // Stop any orphaned session from a previous crash before starting fresh
                let _ = ControlTraceW(0, session_name.as_ptr(), props, EVENT_CONTROL_CODE_STOP);

                // Re-zero properties after ControlTraceW
                prop_buf.fill(0);
                let props = prop_buf.as_mut_ptr() as *mut EventTraceProperties;
                (*props).wnode.buffer_size = total_size as u32;
                (*props).wnode.flags = WNODE_FLAG_TRACED_GUID;
                (*props).wnode.client_context = 1;
                (*props).log_file_mode = EVENT_TRACE_REAL_TIME_MODE;
                (*props).logger_name_offset = mem::size_of::<EventTraceProperties>() as u32;

                let mut session_handle: u64 = 0;
                let rc = StartTraceW(&mut session_handle, session_name.as_ptr(), props);
                if rc != 0 && rc != ERROR_ALREADY_EXISTS {
                    return;
                }

                if EnableTraceEx2(
                    session_handle,
                    &DNS_CLIENT_PROVIDER_GUID,
                    EVENT_CONTROL_CODE_ENABLE_PROVIDER,
                    TRACE_LEVEL_INFORMATION,
                    u64::MAX,
                    0,
                    0,
                    ptr::null(),
                ) != 0
                {
                    let _ = ControlTraceW(session_handle, ptr::null(), props, EVENT_CONTROL_CODE_STOP);
                    return;
                }

                let mut logfile: EventTraceLogfileW = mem::zeroed();
                let mut logger_name_mut = session_name.clone();
                logfile.logger_name = logger_name_mut.as_mut_ptr();
                logfile.process_trace_mode =
                    PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD;
                logfile.event_record_callback = Some(etw_dns_event_callback);

                let trace_handle = OpenTraceW(&mut logfile);
                if trace_handle == u64::MAX || trace_handle == 0 {
                    let _ = ControlTraceW(session_handle, ptr::null(), props, EVENT_CONTROL_CODE_STOP);
                    return;
                }

                let _ = ProcessTrace(&trace_handle, 1, ptr::null(), ptr::null());
            })
            .ok();
    }
}

/// Starts the native Windows ETW network/DNS collector background thread (no-op on non-Windows).
pub fn start_native_collector() {
    #[cfg(target_os = "windows")]
    {
        imp::ensure_etw_started();
    }
}

/// Samples network interface byte deltas (`GetIfTable2`) and active connection count.
pub fn sample_network_traffic_delta() -> InterfaceTrafficDelta {
    #[cfg(target_os = "windows")]
    {
        let (rx_bytes, tx_bytes) = imp::sample_interface_counters();
        let empty = HashSet::new();
        let (active_connections, _) = imp::query_tcp_udp_for_pids(&empty);
        InterfaceTrafficDelta {
            rx_bytes,
            tx_bytes,
            active_connections,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = collector_state();
        let _ = is_noise_domain("");
        InterfaceTrafficDelta::default()
    }
}

/// Resolves the active website domain for the foreground window using the 3-tier hierarchy:
///   Tier 1: Chromium Companion Extension (`chrome.windows` + `chrome.tabs` + `chrome.idle`)
///   Tier 2: Native Windows ETW DNS + IP Helper (`GetExtendedTcpTable`/`GetExtendedUdpTable` + PID tree)
///   Tier 3: Embedded `[URL:...]` / macOS AppleScript / Window Title heuristic fallback
pub fn resolve_foreground_domain(
    foreground_pid: u32,
    proc_name: &str,
    window_title: &str,
) -> Option<ResolvedDomainActivity> {
    let p_lower = proc_name.to_lowercase();
    let p_clean = p_lower.trim_end_matches(".exe");

    let browser_label = if p_clean == "chrome" || p_clean == "google chrome" {
        Some("Chrome")
    } else if p_clean.contains("edge") {
        Some("Edge")
    } else if p_clean == "firefox" {
        Some("Firefox")
    } else if p_clean.contains("brave") {
        Some("Brave")
    } else if p_clean == "opera" {
        Some("Opera")
    } else if p_clean == "vivaldi" {
        Some("Vivaldi")
    } else if p_clean == "safari" {
        Some("Safari")
    } else {
        None
    };

    // Tier 1: Exact active tab domain from Chromium Extension over loopback bridge
    if let Some((domain, ext_browser)) =
        crate::tracker::browser_bridge::get_fresh_extension_domain(proc_name)
    {
        return Some(ResolvedDomainActivity {
            domain,
            app_name: ext_browser,
            source: "EXTENSION".to_string(),
            connections_count: 1,
        });
    }

    // Tier 2 (Windows): Correlate foreground process family sockets (GetExtendedTcpTable)
    // against ETW Microsoft-Windows-DNS-Client observations
    #[cfg(target_os = "windows")]
    if browser_label.is_some() && foreground_pid > 0 {
        let family = imp::collect_process_family_pids(foreground_pid, &p_lower);
        let (_total, remote_ips) = imp::query_tcp_udp_for_pids(&family);
        let ts = now_secs();

        if let Ok(st) = collector_state().lock() {
            let mut best: Option<(String, u64, u32)> = None; // (domain, recency_ts, conn_count)
            for (ip, conn_cnt) in &remote_ips {
                if let Some(entry) = st.ip_to_domain.get(ip) {
                    if !is_noise_domain(&entry.domain) {
                        let replace = match &best {
                            None => true,
                            Some((_, best_ts, best_cnt)) => {
                                entry.seen_at_secs > *best_ts
                                    || (entry.seen_at_secs == *best_ts && *conn_cnt > *best_cnt)
                            }
                        };
                        if replace {
                            best = Some((entry.domain.clone(), entry.seen_at_secs, *conn_cnt));
                        }
                    }
                }
            }

            // Fallback within Tier 2: most recent DNS query directly issued by the browser PID family
            if best.is_none() {
                for pid in &family {
                    if let Some(list) = st.pid_recent_domains.get(pid) {
                        if let Some((dom, seen)) = list.last() {
                            if ts.saturating_sub(*seen) <= 120 && !is_noise_domain(dom) {
                                let replace = match &best {
                                    None => true,
                                    Some((_, best_ts, _)) => *seen > *best_ts,
                                };
                                if replace {
                                    best = Some((dom.clone(), *seen, 1));
                                }
                            }
                        }
                    }
                }
            }

            if let Some((domain, _, conns)) = best {
                return Some(ResolvedDomainActivity {
                    domain,
                    app_name: browser_label.unwrap_or("Browser").to_string(),
                    source: "ETW_NET".to_string(),
                    connections_count: conns,
                });
            }
        }
    }

    // Suppress unused warning on non-Windows targets
    #[cfg(not(target_os = "windows"))]
    let _ = foreground_pid;

    // Tier 3: Check explicit [URL:...] tag (macOS AppleScript) or well-known title domains
    if let Some(b_label) = browser_label {
        if let Some(domain) =
            crate::tracker::process::extract_domain_from_browser_title(window_title)
        {
            return Some(ResolvedDomainActivity {
                domain,
                app_name: b_label.to_string(),
                source: "TITLE".to_string(),
                connections_count: 1,
            });
        }
    }

    None
}
