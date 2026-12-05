# Add project specific ProGuard rules here.
# Keep Tauri v2, Firebase Messaging, GMS, FileProvider, and Dukaan classes intact under R8 shrinking.
-keep class app.tauri.** { *; }
-keep class ai.dukaan.pos.** { *; }
-keep class androidx.core.content.FileProvider { *; }
-keep class com.google.firebase.** { *; }
-keep class com.google.android.gms.** { *; }
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod
