use std::path::PathBuf;

fn load_dotenv_to_cargo_env() {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string());
    let base = PathBuf::from(&manifest_dir);
    let candidates = [
        base.join("../.env"),
        base.join(".env"),
        base.join("../../.env"),
    ];

    for path in candidates {
        println!("cargo:rerun-if-changed={}", path.display());
        if let Ok(contents) = std::fs::read_to_string(&path) {
            for line in contents.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = line.split_once('=') {
                    let k = k.trim();
                    let v = v.trim().trim_matches('"').trim_matches('\'');
                    if matches!(
                        k,
                        "BREEZ_API_KEY"
                            | "VITE_BREEZ_API_KEY"
                            | "BREEZE_API_KEY"
                            | "VITE_BREEZE_API_KEY"
                            | "BREEZE_KEY"
                            | "VITE_BREEZE_KEY"
                    ) && !v.is_empty()
                    {
                        println!("cargo:rustc-env={}={}", k, v);
                    }
                }
            }
        }
    }
}

fn compile_macos_biometrics() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()),
    );
    let src = manifest_dir.join("macos").join("biometric_vault.m");
    println!("cargo:rerun-if-changed={}", src.display());

    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR must be set"));
    let obj_path = out_dir.join("biometric_vault.o");
    let lib_path = out_dir.join("libbitnotes_biometric_macos.a");

    let (arch, default_min_os) = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => ("arm64", "11.0"),
        Ok("x86_64") => ("x86_64", "10.15"),
        _ => ("arm64", "11.0"),
    };
    let min_os = std::env::var("MACOSX_DEPLOYMENT_TARGET")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default_min_os.to_string());
    let min_os_flag = format!("-mmacosx-version-min={}", min_os);

    let status = std::process::Command::new("clang")
        .args([
            "-c",
            "-fobjc-arc",
            "-fPIC",
            "-arch",
            arch,
            &min_os_flag,
            "-O2",
            "-o",
        ])
        .arg(&obj_path)
        .arg(&src)
        .status()
        .expect("failed to invoke clang for macOS biometric bridge");
    assert!(
        status.success(),
        "clang failed to compile macOS biometric_vault.m"
    );

    let ar_status = std::process::Command::new("ar")
        .args(["rcs"])
        .arg(&lib_path)
        .arg(&obj_path)
        .status()
        .expect("failed to invoke ar for macOS biometric bridge");
    assert!(
        ar_status.success(),
        "ar failed to archive libbitnotes_biometric_macos.a"
    );

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=bitnotes_biometric_macos");
    println!("cargo:rustc-link-lib=framework=LocalAuthentication");
    println!("cargo:rustc-link-lib=framework=Security");
    println!("cargo:rustc-link-lib=framework=Foundation");
}

fn main() {
    load_dotenv_to_cargo_env();
    compile_macos_biometrics();
    tauri_build::build()
}
