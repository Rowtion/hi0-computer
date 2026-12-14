use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

/// 24-byte SFX trailer appended after `[stub.exe][payload.zip]`:
///   - bytes 0..8  : payload_offset (u64 little-endian, also equals stub_len)
///   - bytes 8..16 : payload_len    (u64 little-endian)
///   - bytes 16..24: magic b"HI0SFX01"
pub const SFX_MAGIC: &[u8; 8] = b"HI0SFX01";
pub const SFX_TRAILER_LEN: u64 = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PayloadMeta {
    pub offset: u64,
    pub len: u64,
}

/// Maximum trailing bytes scanned backwards to locate `HI0SFX01` even after an
/// Authenticode / SignPath PKCS#7 certificate table (typically 8-16 KB) is appended to the PE file.
pub const SFX_TAIL_SCAN_LIMIT: u64 = 65_536;

/// Returns `true` if metadata indicates a symbolic link or Windows NTFS reparse point / junction.
pub fn is_reparse_or_symlink_meta(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// Returns `Ok(true)` if `path` exists and is a symlink or NTFS reparse point / junction.
/// Returns `Ok(false)` if `path` does not exist or is a normal file/directory.
pub fn is_reparse_or_symlink(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(is_reparse_or_symlink_meta(&meta)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

#[cfg(not(windows))]
fn is_os_compat_root_symlink(path: &Path) -> bool {
    matches!(path.to_str(), Some("/tmp" | "/var" | "/etc"))
}

/// Rejects any existing component of `path` (including `path` itself) that is an NTFS reparse point,
/// directory junction, or symbolic link.
pub fn ensure_no_reparse_ancestors(path: &Path) -> io::Result<()> {
    let mut cur = PathBuf::new();
    for comp in path.components() {
        cur.push(comp.as_os_str());
        match comp {
            Component::Prefix(_) | Component::RootDir => continue,
            Component::CurDir => continue,
            Component::ParentDir => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("Refusing parent-traversal component in path: {}", path.display()),
                ));
            }
            Component::Normal(_) => {
                #[cfg(not(windows))]
                if is_os_compat_root_symlink(&cur) {
                    continue;
                }
                if is_reparse_or_symlink(&cur)? {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        format!(
                            "Refusing to traverse NTFS reparse point or symlink: {}",
                            cur.display()
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Creates `target_dir` and any missing intermediate directories while verifying that
/// no existing component along the path is a reparse point / junction / symlink.
pub fn safe_create_dir_all_no_reparse(target_dir: &Path) -> io::Result<()> {
    ensure_no_reparse_ancestors(target_dir)?;
    let mut cur = PathBuf::new();
    for comp in target_dir.components() {
        cur.push(comp.as_os_str());
        match comp {
            Component::Prefix(_) | Component::RootDir | Component::CurDir => continue,
            Component::ParentDir => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("Refusing parent-traversal component in path: {}", target_dir.display()),
                ));
            }
            Component::Normal(_) => {
                #[cfg(not(windows))]
                if is_os_compat_root_symlink(&cur) {
                    continue;
                }
                match fs::symlink_metadata(&cur) {
                    Ok(meta) => {
                        if is_reparse_or_symlink_meta(&meta) {
                            return Err(io::Error::new(
                                io::ErrorKind::PermissionDenied,
                                format!(
                                    "Refusing to enter NTFS reparse point or symlink: {}",
                                    cur.display()
                                ),
                            ));
                        }
                        if !meta.is_dir() {
                            return Err(io::Error::new(
                                io::ErrorKind::AlreadyExists,
                                format!("Expected directory but found non-directory: {}", cur.display()),
                            ));
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        fs::create_dir(&cur)?;
                    }
                    Err(err) => return Err(err),
                }
            }
        }
    }
    Ok(())
}

/// Safely deletes a single regular file after verifying neither it nor any ancestor
/// is an NTFS reparse point / junction / symlink.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn safe_remove_file_no_reparse(path: &Path) -> io::Result<()> {
    ensure_no_reparse_ancestors(path)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_reparse_or_symlink_meta(&meta) {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("Refusing to delete reparse point or symlink: {}", path.display()),
                ));
            }
            if meta.is_dir() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("Refusing to unlink directory as file: {}", path.display()),
                ));
            }
            fs::remove_file(path)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Recursively deletes a directory tree without EVER following NTFS junctions, mount points,
/// or symbolic links. If `root`, any ancestor of `root`, or any entry inside `root` is a
/// reparse point / symlink, deletion is aborted with `PermissionDenied`.
pub fn safe_remove_dir_all_no_reparse(root: &Path) -> io::Result<()> {
    ensure_no_reparse_ancestors(root)?;
    let meta = match fs::symlink_metadata(root) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };
    if is_reparse_or_symlink_meta(&meta) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("Refusing to delete reparse point or symlink: {}", root.display()),
        ));
    }
    if !meta.is_dir() {
        return fs::remove_file(root);
    }

    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let entry_path = entry.path();
        let entry_meta = fs::symlink_metadata(&entry_path)?;
        if is_reparse_or_symlink_meta(&entry_meta) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!(
                    "Refusing to traverse reparse point or symlink during delete: {}",
                    entry_path.display()
                ),
            ));
        }
        if entry_meta.is_dir() {
            safe_remove_dir_all_no_reparse(&entry_path)?;
        } else {
            fs::remove_file(&entry_path)?;
        }
    }
    fs::remove_dir(root)
}

pub fn read_payload_meta(exe_path: &Path) -> io::Result<PayloadMeta> {
    let mut file = File::open(exe_path)?;
    let total_len = file.metadata()?.len();
    if total_len < SFX_TRAILER_LEN {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Installer binary is too small to contain payload trailer",
        ));
    }
    let scan_len = total_len.min(SFX_TAIL_SCAN_LIMIT);
    let scan_start = total_len - scan_len;
    file.seek(SeekFrom::Start(scan_start))?;
    let mut tail = vec![0u8; scan_len as usize];
    file.read_exact(&mut tail)?;

    // Scan backwards so the rightmost valid HI0SFX01 trailer wins even when
    // Authenticode signing appends a certificate table after the trailer.
    let mut idx = tail.len().saturating_sub(SFX_MAGIC.len());
    loop {
        if &tail[idx..idx + SFX_MAGIC.len()] == SFX_MAGIC && idx >= 16 {
            let trailer_start = idx - 16;
            let trailer_file_pos = scan_start + trailer_start as u64;
            let offset = u64::from_le_bytes(tail[trailer_start..trailer_start + 8].try_into().unwrap());
            let len = u64::from_le_bytes(tail[trailer_start + 8..trailer_start + 16].try_into().unwrap());
            if offset > 0
                && len > 0
                && offset.checked_add(len).map_or(false, |end| end == trailer_file_pos)
            {
                return Ok(PayloadMeta { offset, len });
            }
        }
        if idx == 0 {
            break;
        }
        idx -= 1;
    }

    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "No embedded Hi0 installer payload found",
    ))
}

struct SectionReader {
    file: File,
    start: u64,
    len: u64,
    pos: u64,
}

impl SectionReader {
    fn new(mut file: File, start: u64, len: u64) -> io::Result<Self> {
        file.seek(SeekFrom::Start(start))?;
        Ok(Self {
            file,
            start,
            len,
            pos: 0,
        })
    }
}

impl Read for SectionReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.pos >= self.len {
            return Ok(0);
        }
        let remaining = (self.len - self.pos) as usize;
        let to_read = buf.len().min(remaining);
        let n = self.file.read(&mut buf[..to_read])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for SectionReader {
    fn seek(&mut self, style: SeekFrom) -> io::Result<u64> {
        let next: i128 = match style {
            SeekFrom::Start(v) => v as i128,
            SeekFrom::End(delta) => (self.len as i128) + (delta as i128),
            SeekFrom::Current(delta) => (self.pos as i128) + (delta as i128),
        };
        if next < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Cannot seek before start of embedded payload",
            ));
        }
        let clamped = (next as u64).min(self.len);
        self.file.seek(SeekFrom::Start(self.start + clamped))?;
        self.pos = clamped;
        Ok(self.pos)
    }
}

/// Sanitize a ZIP entry path to prevent Zip-Slip traversal (`..` / drive prefixes).
pub fn safe_join_entry(dest_dir: &Path, raw_name: &str) -> Option<PathBuf> {
    let normalized = raw_name.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./").trim_start_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut out = dest_dir.to_path_buf();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    Some(out)
}

/// Extract embedded ZIP payload from `exe_path` into `dest_dir`, emitting progress in `start_pct..=end_pct`.
/// Rejects NTFS reparse points / junctions / symlinks on `dest_dir`, intermediate directories,
/// and target files before writing.
pub fn extract_payload<F>(
    exe_path: &Path,
    meta: PayloadMeta,
    dest_dir: &Path,
    start_pct: u8,
    end_pct: u8,
    mut on_percent: F,
) -> io::Result<()>
where
    F: FnMut(u8),
{
    safe_create_dir_all_no_reparse(dest_dir)?;
    let file = File::open(exe_path)?;
    let reader = SectionReader::new(file, meta.offset, meta.len)?;
    let mut archive = zip::ZipArchive::new(reader)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("Invalid ZIP payload: {e}")))?;

    let total = archive.len().max(1);
    let span = end_pct.saturating_sub(start_pct) as usize;
    let mut last_pct = start_pct;
    on_percent(start_pct);

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("ZIP entry error: {e}")))?;
        let name = entry.name().to_string();

        // Refuse symlink entries inside the payload archive
        if entry
            .unix_mode()
            .map(|mode| (mode & 0o170000) == 0o120000)
            .unwrap_or(false)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Refusing symlink entry in installer payload: {name}"),
            ));
        }

        let normalized = name.replace('\\', "/");
        if normalized.trim_start_matches("./").trim_start_matches('/').is_empty() {
            continue;
        }
        let Some(target) = safe_join_entry(dest_dir, &name) else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Refusing unsafe path in installer payload: {name}"),
            ));
        };

        if entry.is_dir() || name.ends_with('/') || name.ends_with('\\') {
            safe_create_dir_all_no_reparse(&target)?;
        } else {
            if let Some(parent) = target.parent() {
                safe_create_dir_all_no_reparse(parent)?;
            }
            if is_reparse_or_symlink(&target)? {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!(
                        "Refusing to overwrite reparse point or symlink: {}",
                        target.display()
                    ),
                ));
            }
            if let Ok(existing) = fs::symlink_metadata(&target) {
                if existing.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        format!("Refusing to overwrite directory with file: {}", target.display()),
                    ));
                }
                fs::remove_file(&target)?;
            }
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)?;
            io::copy(&mut entry, &mut out)?;
            out.flush()?;
        }

        let pct = start_pct + (((i + 1) * span) / total) as u8;
        if pct != last_pct {
            last_pct = pct;
            on_percent(pct);
        }
    }
    on_percent(end_pct);
    Ok(())
}

/// Copy ONLY the stub installer binary `[0 .. stub_len]` (without the embedded payload)
/// to `dest_uninstaller` so `Uninstall.exe` stays tiny (~2.5 MB).
pub fn copy_stub_uninstaller(
    exe_path: &Path,
    dest_uninstaller: &Path,
    stub_len: u64,
) -> io::Result<()> {
    if let Some(parent) = dest_uninstaller.parent() {
        safe_create_dir_all_no_reparse(parent)?;
    }
    if is_reparse_or_symlink(dest_uninstaller)? {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "Refusing to overwrite reparse point or symlink: {}",
                dest_uninstaller.display()
            ),
        ));
    }
    if let Ok(existing) = fs::symlink_metadata(dest_uninstaller) {
        if existing.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                format!("Expected file path for uninstaller: {}", dest_uninstaller.display()),
            ));
        }
        fs::remove_file(dest_uninstaller)?;
    }
    let src = File::open(exe_path)?;
    let mut limited = src.take(stub_len);
    let mut dst = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest_uninstaller)?;
    io::copy(&mut limited, &mut dst)?;
    dst.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn build_test_sfx(dir: &Path, filename: &str) -> (PathBuf, PayloadMeta, Vec<u8>) {
        let fake_stub = b"MZ_FAKE_STUB_BINARY_CONTENT_1234567890".to_vec();
        let zip_buf = {
            let mut cursor = io::Cursor::new(Vec::<u8>::new());
            {
                let mut zw = zip::ZipWriter::new(&mut cursor);
                let opts = SimpleFileOptions::default();
                zw.start_file("./Hi0.exe", opts).unwrap();
                zw.write_all(b"HI0_EXE_DATA").unwrap();
                zw.start_file("./runtime/app.txt", opts).unwrap();
                zw.write_all(b"HELLO_HI0").unwrap();
                zw.finish().unwrap();
            }
            cursor.into_inner()
        };

        let sfx_path = dir.join(filename);
        {
            let mut f = File::create(&sfx_path).unwrap();
            f.write_all(&fake_stub).unwrap();
            f.write_all(&zip_buf).unwrap();
            f.write_all(&(fake_stub.len() as u64).to_le_bytes()).unwrap();
            f.write_all(&(zip_buf.len() as u64).to_le_bytes()).unwrap();
            f.write_all(SFX_MAGIC).unwrap();
        }
        let meta = read_payload_meta(&sfx_path).unwrap();
        (sfx_path, meta, fake_stub)
    }

    #[test]
    fn rejects_zip_slip_paths() {
        let base = Path::new("/tmp/hi0-test");
        assert!(safe_join_entry(base, "../evil.exe").is_none());
        assert!(safe_join_entry(base, "runtime/../../evil.exe").is_none());
        assert_eq!(
            safe_join_entry(base, "./runtime/node.exe"),
            Some(base.join("runtime").join("node.exe"))
        );
    }

    #[test]
    fn round_trips_sfx_payload_and_stub_copy() {
        let dir = std::env::temp_dir().join(format!("hi0-sfx-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (sfx_path, meta, fake_stub) = build_test_sfx(&dir, "Hi0Setup.exe");
        assert_eq!(meta.offset, fake_stub.len() as u64);

        // Appending a simulated 12 KB Authenticode / SignPath signature block after HI0SFX01
        // must still locate and extract the exact embedded ZIP payload cleanly.
        let signed_sfx_path = dir.join("Hi0Setup-signed.exe");
        fs::copy(&sfx_path, &signed_sfx_path).unwrap();
        {
            let mut f = fs::OpenOptions::new().append(true).open(&signed_sfx_path).unwrap();
            f.write_all(&vec![0x30u8; 12_288]).unwrap();
        }
        let signed_meta = read_payload_meta(&signed_sfx_path).unwrap();
        assert_eq!(signed_meta, meta);

        let extract_dir = dir.join("installed");
        let mut seen = Vec::new();
        extract_payload(&sfx_path, meta, &extract_dir, 10, 60, |p| seen.push(p)).unwrap();
        assert_eq!(fs::read(extract_dir.join("Hi0.exe")).unwrap(), b"HI0_EXE_DATA");
        assert_eq!(
            fs::read(extract_dir.join("runtime").join("app.txt")).unwrap(),
            b"HELLO_HI0"
        );
        assert_eq!(*seen.last().unwrap(), 60);

        let uninst = extract_dir.join("Uninstall.exe");
        copy_stub_uninstaller(&sfx_path, &uninst, meta.offset).unwrap();
        assert_eq!(fs::read(&uninst).unwrap(), fake_stub);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_targets_during_extract_and_delete() {
        use std::os::unix::fs::symlink;

        let dir = std::env::temp_dir().join(format!("hi0-reparse-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let victim_dir = dir.join("victim");
        fs::create_dir_all(&victim_dir).unwrap();
        let victim_file = victim_dir.join("keep.txt");
        fs::write(&victim_file, b"DO_NOT_DELETE").unwrap();

        let (sfx_path, meta, _) = build_test_sfx(&dir, "Hi0Setup.exe");

        // 1. Refuse extraction when destination root is a symlink
        let linked_dest = dir.join("linked-dest");
        symlink(&victim_dir, &linked_dest).unwrap();
        let err = extract_payload(&sfx_path, meta, &linked_dest, 10, 60, |_| {}).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);

        // 2. Refuse extraction when an inner subdirectory (`runtime`) is a pre-planted symlink
        let poisoned_dest = dir.join("poisoned-dest");
        fs::create_dir_all(&poisoned_dest).unwrap();
        symlink(&victim_dir, poisoned_dest.join("runtime")).unwrap();
        let err = extract_payload(&sfx_path, meta, &poisoned_dest, 10, 60, |_| {}).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(!victim_dir.join("app.txt").exists());

        // 3. Refuse safe_remove_dir_all_no_reparse on symlink root or tree containing a symlink
        let err = safe_remove_dir_all_no_reparse(&linked_dest).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&victim_file).unwrap(), b"DO_NOT_DELETE");

        let err = safe_remove_dir_all_no_reparse(&poisoned_dest).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&victim_file).unwrap(), b"DO_NOT_DELETE");

        // 4. Refuse safe_remove_file_no_reparse on symlink file, allow on regular file
        let linked_file = dir.join("linked-file.txt");
        symlink(&victim_file, &linked_file).unwrap();
        let err = safe_remove_file_no_reparse(&linked_file).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(fs::read(&victim_file).unwrap(), b"DO_NOT_DELETE");

        let regular_file = dir.join("regular.txt");
        fs::write(&regular_file, b"ok").unwrap();
        safe_remove_file_no_reparse(&regular_file).unwrap();
        assert!(!regular_file.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
