fn main() {
    // One version for everything, the one of the app.
    println!("cargo:rerun-if-changed=../../package.json");
    let package: serde_json::Value =
        serde_json::from_slice(&std::fs::read("../../package.json").expect("package.json")).expect("valid package.json");
    println!("cargo:rustc-env=NOCTURNE_VERSION={}", package["version"].as_str().expect("a version"));
    tauri_build::build();
}
