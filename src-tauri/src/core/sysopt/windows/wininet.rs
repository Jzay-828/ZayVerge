use super::{Connection, Settings};
use std::{collections::BTreeSet, mem::size_of, ptr};
use windows::{
    Win32::{
        Foundation::{E_FAIL, HGLOBAL},
        NetworkManagement::Rras::{ERROR_BUFFER_TOO_SMALL, RASENTRYNAMEW, RasEnumEntriesW},
        Networking::WinInet::{
            INTERNET_OPTION_PER_CONNECTION_OPTION, INTERNET_OPTION_PROXY_SETTINGS_CHANGED, INTERNET_OPTION_REFRESH,
            INTERNET_PER_CONN, INTERNET_PER_CONN_AUTOCONFIG_URL, INTERNET_PER_CONN_FLAGS, INTERNET_PER_CONN_FLAGS_UI,
            INTERNET_PER_CONN_OPTION_LISTW, INTERNET_PER_CONN_OPTIONW, INTERNET_PER_CONN_OPTIONW_0,
            INTERNET_PER_CONN_PROXY_BYPASS, INTERNET_PER_CONN_PROXY_SERVER, InternetQueryOptionW, InternetSetOptionW,
        },
    },
    core::{Error, HRESULT, HSTRING, Owned, PCWSTR, PWSTR, Result},
};

pub(super) fn connections() -> Result<BTreeSet<Connection>> {
    let mut names = BTreeSet::from([None]);
    let (mut bytes, mut count) = (0, 0);
    let status = unsafe { RasEnumEntriesW(PCWSTR::null(), PCWSTR::null(), None, &mut bytes, &mut count) };
    if status == 0 || (status == ERROR_BUFFER_TOO_SMALL && bytes == 0) {
        return Ok(names);
    }
    if status != ERROR_BUFFER_TOO_SMALL {
        return Err(Error::from_hresult(HRESULT::from_win32(status)));
    }
    let size = size_of::<RASENTRYNAMEW>();
    let mut entries = vec![RASENTRYNAMEW::default(); (bytes as usize).div_ceil(size)];
    entries[0].dwSize = size as u32;
    let status = unsafe {
        RasEnumEntriesW(
            PCWSTR::null(),
            PCWSTR::null(),
            Some(entries.as_mut_ptr()),
            &mut bytes,
            &mut count,
        )
    };
    HRESULT::from_win32(status).ok()?;
    for entry in entries.iter().take(count as usize) {
        let name = entry.szEntryName;
        let len = name.iter().position(|&c| c == 0).unwrap_or(name.len());
        names.insert(Some(HSTRING::from_wide(&name[..len])));
    }
    Ok(names)
}

fn options(connection: &Connection, values: &mut [INTERNET_PER_CONN_OPTIONW]) -> INTERNET_PER_CONN_OPTION_LISTW {
    INTERNET_PER_CONN_OPTION_LISTW {
        dwSize: size_of::<INTERNET_PER_CONN_OPTION_LISTW>() as u32,
        pszConnection: connection
            .as_ref()
            .map_or(PWSTR::null(), |name| PWSTR(name.as_ptr().cast_mut())),
        dwOptionCount: values.len() as u32,
        dwOptionError: 0,
        pOptions: values.as_mut_ptr(),
    }
}

pub(super) fn read(connection: &Connection) -> Result<Settings> {
    // FLAGS_UI preserves the user's automatic detection choice even after a failed discovery.
    let mut values = [
        INTERNET_PER_CONN(INTERNET_PER_CONN_FLAGS_UI),
        INTERNET_PER_CONN_PROXY_SERVER,
        INTERNET_PER_CONN_PROXY_BYPASS,
        INTERNET_PER_CONN_AUTOCONFIG_URL,
    ]
    .map(|option| INTERNET_PER_CONN_OPTIONW {
        dwOption: option,
        ..Default::default()
    });
    let mut list = options(connection, &mut values);
    let mut size = list.dwSize;
    let result = unsafe {
        InternetQueryOptionW(
            None,
            INTERNET_OPTION_PER_CONNECTION_OPTION,
            Some(ptr::from_mut(&mut list).cast()),
            &mut size,
        )
    };
    // Query strings belong to the caller, including any returned before an option failed.
    let [server, bypass, pac] = [1, 2, 3].map(|index| unsafe {
        let value = values[index].Value.pszValue;
        if value.is_null() {
            return HSTRING::new();
        }
        let _allocation = Owned::new(HGLOBAL(value.0.cast()));
        HSTRING::from_wide(value.as_wide())
    });
    result?;
    Ok(Settings {
        flags: unsafe { values[0].Value.dwValue },
        server,
        bypass,
        pac,
    })
}

pub(super) fn write(connection: &Connection, from: &Settings, to: &Settings) -> Result<Settings> {
    let mut values = vec![INTERNET_PER_CONN_OPTIONW {
        dwOption: INTERNET_PER_CONN_FLAGS,
        Value: INTERNET_PER_CONN_OPTIONW_0 { dwValue: to.flags },
    }];
    for (option, old, new) in [
        (INTERNET_PER_CONN_PROXY_SERVER, &from.server, &to.server),
        (INTERNET_PER_CONN_PROXY_BYPASS, &from.bypass, &to.bypass),
        (INTERNET_PER_CONN_AUTOCONFIG_URL, &from.pac, &to.pac),
    ] {
        if old != new {
            values.push(INTERNET_PER_CONN_OPTIONW {
                dwOption: option,
                Value: INTERNET_PER_CONN_OPTIONW_0 {
                    pszValue: PWSTR(new.as_ptr().cast_mut()),
                },
            });
        }
    }
    let list = options(connection, &mut values);
    unsafe {
        InternetSetOptionW(
            None,
            INTERNET_OPTION_PER_CONNECTION_OPTION,
            Some(ptr::from_ref(&list).cast()),
            list.dwSize,
        )?;
    }
    // Inactive values may be normalized by WinINet. Keep what it actually stored as the ownership marker.
    let stored = read(connection)?;
    if !stored.matches_active(to) {
        return Err(Error::new(E_FAIL, "WinINet did not apply the requested proxy settings"));
    }
    Ok(stored)
}

pub(super) fn notify() -> Result<()> {
    unsafe {
        InternetSetOptionW(None, INTERNET_OPTION_PROXY_SETTINGS_CHANGED, None, 0)?;
        InternetSetOptionW(None, INTERNET_OPTION_REFRESH, None, 0)
    }
}
