fn main() {
    // Keep Tauri's Common Controls v6 manifest. Some MinGW GCC versions add a
    // second manifest at link time. Override just that rule for this executable.
    if std::env::var("TARGET").as_deref() == Ok("x86_64-pc-windows-gnu") {
        if let Ok(specs) = std::process::Command::new("gcc").arg("-dumpspecs").output() {
            let rules = String::from_utf8_lossy(&specs.stdout);
            let manifest = "%{!shared:%:if-exists(default-manifest.o%s)}";
            if let Some(rule) = rules
                .lines()
                .skip_while(|s| *s != "*endfile:")
                .nth(1)
                .filter(|rule| rule.contains(manifest))
            {
                let path = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
                    .join("preview.specs");
                std::fs::write(
                    &path,
                    format!("*endfile:\n{}\n\n", rule.replace(manifest, "")),
                )
                .unwrap();
                println!("cargo:rustc-link-arg=-specs={}", path.display());
            }
        }
    }
    tauri_build::build();
}
