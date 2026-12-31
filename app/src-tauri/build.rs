fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/studio_dictation.m");
        cc::Build::new()
            .file("src/studio_dictation.m")
            .flag("-fobjc-arc")
            .compile("storybook_dictation");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
    }
    tauri_build::build()
}
