const COMMANDS: &[&str] = &[
    "get_fcm_token",
    "get_mobile_device_info",
    "get_notification_status",
    "open_notification_settings",
    "consume_pending_notification_nav",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
