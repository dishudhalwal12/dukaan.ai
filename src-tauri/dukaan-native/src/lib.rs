use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "android")]
use tauri::plugin::PluginHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FcmTokenResponse {
    pub token: Option<String>,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MobileDeviceInfo {
    pub manufacturer: Option<String>,
    pub model: Option<String>,
    pub brand: Option<String>,
    pub device: Option<String>,
    pub os_name: String,
    pub os_version: Option<String>,
    pub sdk_int: Option<i64>,
    pub app_version: Option<String>,
    pub battery_level_percentage: Option<i64>,
    pub is_device_charging: Option<bool>,
    pub total_ram_gb: Option<f64>,
    pub storage_total_bytes: Option<i64>,
    pub storage_free_bytes: Option<i64>,
    pub network_type: Option<String>,
    pub locale: Option<String>,
    pub timezone: Option<String>,
}

pub struct DukaanNative<R: Runtime> {
    #[cfg(target_os = "android")]
    handle: PluginHandle<R>,
    #[cfg(not(target_os = "android"))]
    _marker: std::marker::PhantomData<fn() -> R>,
}

impl<R: Runtime> DukaanNative<R> {
    pub fn get_fcm_token(&self) -> Result<FcmTokenResponse, String> {
        #[cfg(target_os = "android")]
        {
            return self
                .handle
                .run_mobile_plugin::<FcmTokenResponse>("getFcmToken", ())
                .map_err(|e| e.to_string());
        }

        #[cfg(target_os = "ios")]
        {
            Ok(FcmTokenResponse {
                token: None,
                platform: "ios".to_string(),
            })
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            Ok(FcmTokenResponse {
                token: None,
                platform: "desktop".to_string(),
            })
        }
    }

    pub fn get_mobile_device_info(&self) -> Result<MobileDeviceInfo, String> {
        #[cfg(target_os = "android")]
        {
            return self
                .handle
                .run_mobile_plugin::<MobileDeviceInfo>("getMobileDeviceInfo", ())
                .map_err(|e| e.to_string());
        }

        #[cfg(not(target_os = "android"))]
        {
            let os_name = if cfg!(target_os = "ios") {
                "iOS"
            } else if cfg!(target_os = "macos") {
                "macOS"
            } else {
                std::env::consts::OS
            };
            Ok(MobileDeviceInfo {
                manufacturer: if cfg!(target_os = "ios") || cfg!(target_os = "macos") {
                    Some("Apple".to_string())
                } else {
                    None
                },
                model: None,
                brand: if cfg!(target_os = "ios") || cfg!(target_os = "macos") {
                    Some("Apple".to_string())
                } else {
                    None
                },
                device: None,
                os_name: os_name.to_string(),
                os_version: None,
                sdk_int: None,
                app_version: None,
                battery_level_percentage: None,
                is_device_charging: None,
                total_ram_gb: None,
                storage_total_bytes: None,
                storage_free_bytes: None,
                network_type: None,
                locale: None,
                timezone: None,
            })
        }
    }
}

#[tauri::command]
fn get_fcm_token<R: Runtime>(app: tauri::AppHandle<R>) -> Result<FcmTokenResponse, String> {
    app.state::<DukaanNative<R>>().get_fcm_token()
}

#[tauri::command]
fn get_mobile_device_info<R: Runtime>(app: tauri::AppHandle<R>) -> Result<MobileDeviceInfo, String> {
    app.state::<DukaanNative<R>>().get_mobile_device_info()
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("dukaan-native")
        .invoke_handler(tauri::generate_handler![
            get_fcm_token,
            get_mobile_device_info
        ])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let state = {
                let handle = api.register_android_plugin("ai.dukaan.pos.bridge", "DukaanNativePlugin")?;
                DukaanNative { handle }
            };
            #[cfg(not(target_os = "android"))]
            let state: DukaanNative<R> = {
                let _ = api;
                DukaanNative {
                    _marker: std::marker::PhantomData,
                }
            };
            app.manage(state);
            Ok(())
        })
        .build()
}
