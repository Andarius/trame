#![allow(unsafe_code, reason = "Hermes JSI FFI")]
// Plugin scripts as Hermes bytecode: parsing one from source at every start takes ~20 ms per 100 KB.
use sha2::{Digest, Sha256};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    fs,
    path::{Path, PathBuf},
};

/// Bytecode generation recurses with the script's nesting.
const COMPILE_STACK: usize = 16 << 20;
const DIGEST: usize = 32;

type Take = extern "C" fn(*mut c_void, *const u8, usize);
unsafe extern "C" {
    fn script_compile(
        source: *const u8,
        len: usize,
        name: *const c_char,
        take: Take,
        context: *mut c_void,
    ) -> bool;
}

/// `<cache>/scripts/<last segment of the script's route>.hbc`: an updated script replaces its own.
fn file(name: &str) -> Option<PathBuf> {
    let stem = name.rsplit('/').next()?;
    let safe = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
    (!stem.is_empty() && stem.chars().all(safe))
        .then(|| Some(crate::remote::cache_dir("scripts")?.join(format!("{stem}.hbc"))))?
}

fn digest(parts: &[&[u8]]) -> [u8; DIGEST] {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    hash.finalize().into()
}

/// The bytecode stored for this source and engine; Hermes trusts it, so a damaged file is a miss.
fn read(file: &Path, source: &[u8], version: u32) -> Option<Box<[u8]>> {
    let mut stored = fs::read(file).ok()?;
    let (key, rest) = stored.split_first_chunk::<DIGEST>()?;
    let (sum, bytecode) = rest.split_first_chunk::<DIGEST>()?;
    if *key != digest(&[&version.to_le_bytes(), source]) || *sum != digest(&[bytecode]) {
        return None;
    }
    stored.drain(..2 * DIGEST);
    Some(stored.into_boxed_slice())
}

fn write(file: &Path, source: &[u8], version: u32, bytecode: &[u8]) -> std::io::Result<()> {
    let dir = file.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let mut stored = Vec::with_capacity(2 * DIGEST + bytecode.len());
    stored.extend(digest(&[&version.to_le_bytes(), source]));
    stored.extend(digest(&[bytecode]));
    stored.extend(bytecode);
    let temp = file.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temp, stored)?;
    fs::rename(temp, file)
}

extern "C" fn take(context: *mut c_void, bytes: *const u8, len: usize) {
    // SAFETY: `compile` passes its own Vec, and Hermes a buffer that outlives this call
    unsafe {
        (*context.cast::<Vec<u8>>()).extend_from_slice(std::slice::from_raw_parts(bytes, len));
    }
}

fn compile(name: &CStr, source: &[u8]) -> Option<Vec<u8>> {
    let mut bytecode = Vec::new();
    // SAFETY: every pointer lives across this synchronous call
    unsafe {
        script_compile(
            source.as_ptr(),
            source.len(),
            name.as_ptr(),
            take,
            (&raw mut bytecode).cast(),
        )
    }
    .then_some(bytecode)
}

/// The script's bytecode for `script_release` to free, or null to evaluate its source.
#[unsafe(no_mangle)]
extern "C" fn script_lookup(
    name: *const c_char,
    source: *const u8,
    len: usize,
    version: u32,
    size: *mut usize,
) -> *mut u8 {
    // SAFETY: the bridge passes a C string, its source and a place for the size
    let (name, source) = unsafe {
        (
            CStr::from_ptr(name).to_string_lossy(),
            std::slice::from_raw_parts(source, len),
        )
    };
    let Some(bytecode) = file(&name).and_then(|file| read(&file, source, version)) else {
        return std::ptr::null_mut();
    };
    unsafe { *size = bytecode.len() };
    Box::into_raw(bytecode).cast()
}

#[unsafe(no_mangle)]
extern "C" fn script_release(bytes: *mut u8, len: usize) {
    // SAFETY: the pointer and length `script_lookup` returned
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(bytes, len)) });
}

/// Compiles a script evaluated from source, in the background, for the next start.
#[unsafe(no_mangle)]
extern "C" fn script_store(name: *const c_char, source: *const u8, len: usize, version: u32) {
    // SAFETY: as in `script_lookup`; both are copied before the thread starts
    let (name, source): (CString, Box<[u8]>) = unsafe {
        (
            CStr::from_ptr(name).to_owned(),
            std::slice::from_raw_parts(source, len).into(),
        )
    };
    let Some(file) = file(&name.to_string_lossy()) else {
        return;
    };
    let store = move || {
        let Some(bytecode) = compile(&name, &source) else {
            return;
        };
        if let Err(e) = write(&file, &source, version, &bytecode) {
            eprintln!("plugin script cache {}: {e}", file.display());
        }
    };
    // without a thread, the next start reads the source again
    let _ = std::thread::Builder::new()
        .name("script-cache".into())
        .stack_size(COMPILE_STACK)
        .spawn(store);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_bytecode_is_used_only_intact_and_for_its_own_source() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("scripts/hello.js.hbc");
        let bytecode = compile(c"hello.js", b"globalThis.hello = 1;").unwrap();
        write(&file, b"source", 98, &bytecode).unwrap();
        assert_eq!(read(&file, b"source", 98).as_deref(), Some(&*bytecode));
        assert!(read(&file, b"changed", 98).is_none(), "another source");
        assert!(read(&file, b"source", 99).is_none(), "another engine");

        let whole = fs::read(&file).unwrap();
        let mut flipped = whole.clone();
        *flipped.last_mut().unwrap() ^= 1;
        for damaged in [&flipped[..], &whole[..whole.len() - 1], &whole[..40], &[]] {
            fs::write(&file, damaged).unwrap();
            assert!(read(&file, b"source", 98).is_none(), "{}", damaged.len());
        }
        assert!(compile(c"broken.js", b"function (").is_none());
    }

    #[test]
    fn a_script_name_is_one_file_in_the_cache() {
        let name = |route| Some(file(route)?.file_name()?.to_str()?.to_owned());
        assert_eq!(
            name("/api/plugins/web/wasm/k8s.js").as_deref(),
            Some("k8s.js.hbc")
        );
        assert_eq!(name("/api/plugins/web/wasm/%2E%2E"), None);
        assert_eq!(name("a/"), None);
    }
}
