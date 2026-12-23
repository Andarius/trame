use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_main() -> PathBuf {
    Command::new("git")
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|git_dir| Path::new(git_dir.trim()).parent().map(Path::to_owned))
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

fn run(command: &mut Command) {
    let status = command
        .status()
        .unwrap_or_else(|e| panic!("{command:?}: {e}"));
    assert!(status.success(), "{command:?} exited with {status}");
}

fn main() {
    let build = env::var_os("HERMES_BUILD_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| repo_main().join(".build/hermes"));
    let source = env::var_os("HERMES_SOURCE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| build.with_file_name("hermes-src"));
    println!("cargo:rerun-if-env-changed=HERMES_BUILD_DIR");
    println!("cargo:rerun-if-env-changed=HERMES_SOURCE_DIR");
    println!("cargo:rerun-if-env-changed=TRAME_DESKTOP_PLUGINS_BUNDLE");
    if let Some(bundle) = env::var_os("TRAME_DESKTOP_PLUGINS_BUNDLE") {
        println!("cargo:rerun-if-changed={}", Path::new(&bundle).display());
    }
    for path in [
        "native",
        "ui/src",
        "ui/build.mjs",
        "ui/package.json",
        "ui/package-lock.json",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }

    let compiler = build.join("bin/hermesc");
    assert!(compiler.is_file(), "Run scripts/build-hermes.sh first");
    println!("cargo:rerun-if-changed={}", compiler.display());
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let target = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    println!("cargo:rustc-check-cfg=cfg(webview_helper)");
    if env::var_os("CARGO_FEATURE_WEBVIEW").is_some()
        && matches!(target.as_str(), "linux" | "macos")
    {
        for path in [
            "src/webview/worker.c",
            "src/webview/worker.m",
            "ui/webview-assets",
            "ui/build-webview.mjs",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let helper = out.join("trame-webview");
        let mut compiler = cc::Build::new().get_compiler().to_command();
        if target == "macos" {
            run(compiler
                .args([
                    "-fobjc-arc",
                    "-O2",
                    "-Wall",
                    "-Wextra",
                    "src/webview/worker.m",
                    "-framework",
                    "Cocoa",
                    "-framework",
                    "WebKit",
                    "-o",
                ])
                .arg(&helper));
        } else {
            let flags = Command::new("pkg-config")
                .args(["--cflags", "--libs", "webkit2gtk-4.1"])
                .output()
                .expect("pkg-config is required by the webview feature");
            assert!(
                flags.status.success(),
                "Install webkit2gtk-4.1 development files or build with --no-default-features"
            );
            run(compiler
                .args([
                    "-std=gnu11",
                    "-O2",
                    "-Wall",
                    "-Wextra",
                    "src/webview/worker.c",
                    "-o",
                ])
                .arg(&helper)
                .args(
                    std::str::from_utf8(&flags.stdout)
                        .unwrap()
                        .split_whitespace(),
                ));
        }
        run(Command::new("node").arg("ui/build-webview.mjs").arg(&out));
        println!("cargo:rustc-cfg=webview_helper");
    }
    let bundle = out.join("gallery.js");
    run(Command::new("node").arg("ui/build.mjs").arg(&bundle));
    if env::var("PROFILE").as_deref() == Ok("debug") {
        println!("cargo:rustc-cfg=hermes_source");
    } else {
        run(Command::new(compiler)
            .args([
                "-O",
                "-g1",
                "-Xes6-block-scoping",
                "-Wno-undefined-variable",
                "-emit-binary",
                "-out",
            ])
            .arg(out.join("gallery.hbc"))
            .arg(bundle));
    }
    println!("cargo:rustc-check-cfg=cfg(hermes_source)");

    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .include(source.join("API"))
        .include(source.join("API/jsi"))
        .include(source.join("public"))
        .file("native/bridge.cpp")
        .warnings(false)
        .compile("trame_bridge");
    for (dir, name) in [
        ("API/hermes", "compileJS"),
        ("lib", "hermesvm_a"),
        ("jsi", "jsi"),
        ("external/boost/boost_1_86_0/libs/context", "boost_context"),
    ] {
        println!(
            "cargo:rustc-link-search=native={}",
            build.join(dir).display()
        );
        println!("cargo:rustc-link-lib=static={name}");
        println!(
            "cargo:rerun-if-changed={}",
            build.join(dir).join(format!("lib{name}.a")).display()
        );
    }
    // Apple builds Hermes on libc++ and CoreFoundation's Unicode instead of ICU.
    if target == "macos" {
        println!("cargo:rustc-link-lib=c++");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=Foundation");
    } else {
        for name in [
            "stdc++", "icui18n", "icuuc", "icudata", "dl", "pthread", "m",
        ] {
            println!("cargo:rustc-link-lib={name}");
        }
    }
}
