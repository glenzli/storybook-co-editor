//! Shared advisory file locks. Each lock is a stable file whose inode is never
//! removed on release. The OS releases ownership when its handle closes.
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use uuid::Uuid;

pub(crate) struct InstanceFileLock {
    _file: File,
}

fn directory_exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid lock directory",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn ensure_directory(path: &Path) -> io::Result<()> {
    if !directory_exists(path)? {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(path)?;
        if !directory_exists(path)? {
            return Err(io::ErrorKind::NotFound.into());
        }
    }
    Ok(())
}

/// For app-owned directories holding instance identity and peer credentials.
pub(crate) fn ensure_private_directory(path: &Path) -> io::Result<()> {
    ensure_directory(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn regular_or_missing(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid lock file",
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn private_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options
}

fn acquire(path: &Path, wait: bool) -> io::Result<Option<InstanceFileLock>> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    ensure_directory(parent)?;
    regular_or_missing(path)?;
    let file = private_options().create(true).truncate(false).open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    if lock_handle(&file, wait)? {
        Ok(Some(InstanceFileLock { _file: file }))
    } else {
        Ok(None)
    }
}

#[cfg(unix)]
fn lock_handle(file: &File, wait: bool) -> io::Result<bool> {
    use std::os::fd::AsRawFd;
    let mode = libc::LOCK_EX | if wait { 0 } else { libc::LOCK_NB };
    loop {
        // SAFETY: file owns an open descriptor for the duration of this call.
        if unsafe { libc::flock(file.as_raw_fd(), mode) } == 0 {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => continue,
            code if !wait && (code == Some(libc::EWOULDBLOCK) || code == Some(libc::EAGAIN)) => {
                return Ok(false)
            }
            _ => return Err(error),
        }
    }
}

#[cfg(windows)]
fn lock_handle(file: &File, wait: bool) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;
    // The file handle was opened synchronously. The byte lock extends to an
    // initially empty file and does not depend on the file's contents.
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let flags = LOCKFILE_EXCLUSIVE_LOCK | if wait { 0 } else { LOCKFILE_FAIL_IMMEDIATELY };
    let result = unsafe {
        LockFileEx(
            file.as_raw_handle() as HANDLE,
            flags,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if result != 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if !wait && error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
        Ok(false)
    } else {
        Err(error)
    }
}

pub(crate) fn lock_file(path: &Path) -> Result<InstanceFileLock, String> {
    acquire(path, true)
        .map_err(|_| "STORYBOOK_LOCK_FAILED".to_string())?
        .ok_or_else(|| "STORYBOOK_LOCK_FAILED".to_string())
}

pub(crate) fn try_lock_file(path: &Path) -> Result<Option<InstanceFileLock>, String> {
    acquire(path, false).map_err(|_| "STORYBOOK_LOCK_FAILED".to_string())
}

/// Publish a complete local JSON file through a same-directory atomic replace.
pub(crate) fn write_private_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    ensure_directory(parent)?;
    regular_or_missing(path)?;
    let temporary = parent.join(format!(".write-{}.tmp", Uuid::new_v4()));
    let result = (|| {
        let mut file = private_options().create_new(true).open(&temporary)?;
        serde_json::to_writer(&mut file, value).map_err(io::Error::other)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        let _ = File::open(parent).and_then(|directory| directory.sync_all());
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storyboard_jobs::TaskDirectory;

    #[test]
    fn lease_conflicts_and_releases_without_removing_the_inode() {
        let directory = TaskDirectory::create().unwrap();
        let first = directory.path().join("first.lock");
        let second = directory.path().join("second.lock");
        let lease = try_lock_file(&first).unwrap().unwrap();
        assert!(try_lock_file(&first).unwrap().is_none());
        assert!(try_lock_file(&second).unwrap().is_some());
        drop(lease);
        assert!(first.is_file());
        assert!(try_lock_file(&first).unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn lock_refuses_a_symlink() {
        let directory = TaskDirectory::create().unwrap();
        let original = directory.path().join("original");
        fs::write(&original, "original").unwrap();
        let symlink = directory.path().join("alias.lock");
        std::os::unix::fs::symlink(&original, &symlink).unwrap();
        assert!(try_lock_file(&symlink).is_err());
        assert_eq!(fs::read_to_string(original).unwrap(), "original");
    }
}
