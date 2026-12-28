fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/audio/macos_process_tap.m");
        println!("cargo:rerun-if-changed=src/macos_screen_capture.m");
        cc::Build::new()
            .file("src/audio/macos_process_tap.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=14.2")
            .compile("vk_macos_process_tap");
        cc::Build::new()
            .file("src/macos_screen_capture.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=14.2")
            .compile("vk_macos_screen_capture");
        println!("cargo:rustc-link-lib=framework=CoreAudio");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
    tauri_build::build();
}
