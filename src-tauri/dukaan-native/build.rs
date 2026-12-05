const COMMANDS: &[&str] = &["get_fcm_token", "get_mobile_device_info"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
