//! The native stable Rustup distribution, not rustup's shims or Cargo's private state.
use super::*;

fn hashed(name: &str, suffix: &str) -> bool {
    name.strip_suffix(suffix)
        .and_then(|s| s.strip_prefix("lib"))
        .and_then(|s| s.rsplit_once('-'))
        .is_some_and(|(lib, hash)| {
            !lib.is_empty()
                && lib.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                && hash.len() == 16
                && hash.bytes().all(|b| b.is_ascii_hexdigit())
        })
}
fn libraries(dir: &File, relative: &str, target: bool) -> io::Result<Vec<Pinned>> {
    let mut files = Vec::new();
    for (n, entry) in fs::Dir::read_from(dir)?.enumerate() {
        if n > 128 {
            return forbidden();
        }
        let entry = entry?;
        let Ok(name) = entry.file_name().to_str() else {
            continue;
        };
        if name.len() > 100 {
            continue;
        }
        let magic = if target && hashed(name, ".rlib") {
            b"!<arch>\n".as_slice()
        } else if target && hashed(name, ".rmeta") {
            b"rust\0\0\0".as_slice()
        } else if target && name.starts_with("libstd-") && hashed(name, ".so") {
            EXEC
        } else if !target
            && ((name.starts_with("librustc_driver-") && hashed(name, ".so"))
                || (name.starts_with("libLLVM.so.")
                    && name.ends_with("-stable")
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))))
        {
            EXEC
        } else {
            continue;
        };
        files.push(pin(
            dir,
            name,
            format!("{ROOT}/{relative}/{name}"),
            magic,
            false,
        )?);
    }
    Ok(files)
}
pub(super) fn collect(result: &mut HomeTools, home: &File) {
    if !cfg!(target_env = "gnu") {
        return;
    }
    let arch = std::env::consts::ARCH;
    if !matches!(arch, "x86_64" | "aarch64") {
        return;
    }
    let host = format!("{arch}-unknown-linux-gnu");
    let Ok(dist) = beneath(home, &[".rustup", "toolchains", &format!("stable-{host}")]) else {
        return;
    };
    let Ok(bin) = beneath(&dist, &["bin"]) else {
        return;
    };
    let Ok(cargo) = pin(&bin, "cargo", format!("{ROOT}/bin/cargo"), EXEC, true) else {
        return;
    };
    result.register(&["cargo"], vec![cargo]);
    let compiler = (|| -> io::Result<Vec<Pinned>> {
        let rustc = pin(&bin, "rustc", format!("{ROOT}/bin/rustc"), EXEC, true)?;
        let lib = beneath(&dist, &["lib"])?;
        let mut files = libraries(&lib, "lib", false)?;
        if !files.iter().any(|f| f.dest.contains("/librustc_driver-")) {
            return forbidden();
        }
        let target = beneath(&lib, &["rustlib", &host, "lib"])?;
        let sys = libraries(&target, &format!("lib/rustlib/{host}/lib"), true)?;
        if !sys
            .iter()
            .any(|f| f.dest.contains("/libstd-") && f.dest.ends_with(".rlib"))
        {
            return forbidden();
        }
        files.extend(sys);
        if let Ok(linkers) = beneath(&lib, &["rustlib", &host, "bin"]) {
            if let Ok(linker) = pin(
                &linkers,
                "rust-lld",
                format!("{ROOT}/lib/rustlib/{host}/bin/rust-lld"),
                EXEC,
                true,
            ) {
                files.push(linker);
            }
        }
        files.push(rustc);
        Ok(files)
    })();
    if let Ok(files) = compiler {
        result.register(&["rustc"], files);
    }
}
