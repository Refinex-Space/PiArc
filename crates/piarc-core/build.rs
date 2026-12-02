//! Compile the small Darwin-only connection identity check.
fn main() {
    println!("cargo:rerun-if-changed=src/computer/peer.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/computer/peer.m")
            .flag("-fobjc-arc")
            .compile("piarc_computer_peer");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=Security");
    }
}
