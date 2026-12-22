fn main() {
    #[cfg(windows)]
    {
        let version = std::env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
        let mut res = tauri_winres::WindowsResource::new();
        res.set("CompanyName", "SuperAgent");
        res.set("ProductName", "SuperAgent");
        res.set("FileDescription", "SuperAgent Native Runtime Binary");
        res.set("FileVersion", &version);
        res.set("ProductVersion", &version);
        if let Err(err) = res.compile() {
            panic!("failed to embed Windows VERSIONINFO resource: {err}");
        }
    }
}
