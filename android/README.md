# Terminal V4 for Android

The native launcher opens an existing Terminal V4 server in an [Android Custom Tab](https://developer.chrome.com/docs/android/custom-tabs/guide-get-started) or the browser available on the device. The server supplies the responsive workspace. The launcher does not embed a terminal, store login tokens, provide offline access or run a background service.

## Connect

1. Make the server reachable from the phone at an HTTPS origin with a trusted certificate. Use a trusted reverse proxy or a private network with HTTPS. A development server running plain HTTP on a laptop is insufficient.
2. Enter an address such as `https://workspace.example.com` or `https://workspace.example.com:8443`. Use a host and optional port only. Paste no tokens, sharing links or credentials.
3. Optionally check **Remember this address on this device**. Tap **Open workspace** and verify the browser address before signing in. Never proceed through a certificate warning.
4. Use Android Back to return to the launcher. Unchecking the box removes the stored origin from the launcher's private preferences. This does not erase browser history, cookies or server sessions. Sign out in Terminal V4.

The app requests no permissions. The browser handles TLS, redirects, authentication, and device permission prompts. Other apps cannot use launcher extras to supply a destination. A successful launch only means Android handed the URL to a handler. Availability, login success and browser feature support still depend on the server and device.

## Build and verify

Use JDK 17 with [Android Gradle Plugin 8.9](https://developer.android.com/build/releases/agp-8-9-0-release-notes), Android SDK platform 35 and Build Tools 35.0.0. Set `ANDROID_HOME` or open this directory in Android Studio. Android 8.0 (API 26) or later is required on the phone.

```sh
cd android
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

On Windows use `gradlew.bat`. The debug build is written to `app/build/outputs/apk/debug/app-debug.apk`. Distribution signing and Play Store publishing are outside this project.

For a device smoke test, verify that an invalid or plaintext URL keeps the form open. Connect to a test HTTPS workspace, sign in and open a terminal. Rotate the phone and return with Back. Check that the saved address survives relaunch only when opted in. Uncheck it, relaunch, and verify that the field is empty. Confirm that signing out in the workspace ends the browser session.
