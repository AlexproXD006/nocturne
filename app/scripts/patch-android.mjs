#!/usr/bin/env node
// Hardens and brands the Capacitor-generated Android project (android/).
//
// Idempotent: running it twice leaves the project byte-for-byte unchanged.
// The patch_* helpers are pure (string in -> string out) so they can be unit-tested
// (see scripts/patch-android.test.mjs). The CLI at the bottom applies them to disk.
//
// Usage:
//   node scripts/patch-android.mjs            patch ./android in place
//   node scripts/patch-android.mjs --check    exit 1 if anything would change
//
// Environment (all optional):
//   NOCTURNE_LAN_HOSTS       comma separated hosts/IPs that may be reached over plain http
//                            (development only, e.g. "192.168.1.50,nas.local")
//   NOCTURNE_VERSION_CODE    integer versionCode (CI sets this; default derives from package.json)
//   NOCTURNE_KEYSTORE & friends are read by Gradle at build time, not by this script.

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const APP_ID = 'es.alexcloudweb.nocturne'
export const BACKGROUND = '#070a12'
export const ICON_PLATE = '#0d1424'

export const PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.WAKE_LOCK',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
  'android.permission.POST_NOTIFICATIONS',
  // Offline downloads: the download service is a dataSync foreground service; the job scheduler that restarts it
  // after a reboot / when Wi-Fi returns needs RECEIVE_BOOT_COMPLETED; ACCESS_NETWORK_STATE feeds the offline banner.
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.RECEIVE_BOOT_COMPLETED',
  'android.permission.ACCESS_NETWORK_STATE',
  // In-app updates: the downloaded APK is handed to the system installer (the user still confirms it).
  'android.permission.REQUEST_INSTALL_PACKAGES'
]

/** Application subclass that installs the crash reporter (see .../diag/Diag.java). */
export const APPLICATION_CLASS = '.NocturneApplication'

export const REQUIRED_CONFIG_CHANGES = ['orientation', 'screenSize', 'keyboardHidden']

/** AndroidX Media3 (system media controls). Bump here; the patch rewrites the gradle block. */
export const MEDIA3_VERSION = '1.11.1'

/** AndroidX WorkManager (periodic background update check, see .../updates/UpdateCheckWorker.java). */
export const WORK_VERSION = '2.11.2'

/** AndroidX Palette (adaptive widget colours from the cover, see .../widget/CoverLoader.java). */
export const PALETTE_VERSION = '1.0.0'

/** UnifiedPush: Web Push through Google Play services (messages of friends with the app closed, see .../push/). */
export const PUSH_CONNECTOR_VERSION = '3.3.6'
export const PUSH_DISTRIBUTOR_VERSION = '3.1.0'

/** The Media3 library service: ExoPlayer, the now-playing notification and the Android Auto browse tree (see android/app/src/main/java/.../media/). */
export const MEDIA_SERVICE_CLASS = '.media.NocturneMediaService'
export const MEDIA_SERVICE_MARKER = 'nocturne:media-service'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------------------
// AndroidManifest.xml
// ---------------------------------------------------------------------------

function setTagAttribute(tag, name, value) {
  const attr = new RegExp(`(\\s)${name.replace(/[.:]/g, '\\$&')}="[^"]*"`)
  if (attr.test(tag)) return tag.replace(attr, `$1${name}="${value}"`)
  return tag.replace(/^(<[a-zA-Z]+)/, `$1\n        ${name}="${value}"`)
}

/** Merges `required` into a pipe separated android:configChanges value. */
export function mergeConfigChanges(current, required = REQUIRED_CONFIG_CHANGES) {
  const parts = current ? current.split('|').filter(Boolean) : []
  for (const r of required) if (!parts.includes(r)) parts.push(r)
  return parts.join('|')
}

export function patchManifest(xml) {
  let out = xml

  out = out.replace(/<application\b[^>]*>/, (tag) => {
    let t = tag
    t = setTagAttribute(t, 'android:name', APPLICATION_CLASS)
    t = setTagAttribute(t, 'android:allowBackup', 'false')
    t = setTagAttribute(t, 'android:usesCleartextTraffic', 'false')
    t = setTagAttribute(t, 'android:networkSecurityConfig', '@xml/network_security_config')
    return t
  })

  out = out.replace(/<activity\b[^>]*>/, (tag) => {
    const m = /android:configChanges="([^"]*)"/.exec(tag)
    return setTagAttribute(tag, 'android:configChanges', mergeConfigChanges(m?.[1]))
  })

  out = ensureLinks(out)
  out = ensureMediaService(out)
  out = ensureDownloadService(out)
  out = ensurePushService(out)
  out = ensureWidgets(out)
  out = ensureFileProvider(out)
  out = ensureInstagramQueries(out)
  out = ensureMediaControllerQueries(out)

  const missing = PERMISSIONS.filter((p) => !new RegExp(`<uses-permission[^>]*android:name="${p.replace(/\./g, '\\.')}"`).test(out))
  if (missing.length) {
    const lines = missing.map((p) => `    <uses-permission android:name="${p}" />`).join('\n')
    out = out.replace(/\s*<\/manifest>\s*$/, `\n${lines}\n</manifest>\n`)
  }
  return out
}

export const LINKS_MARKER = 'nocturne:links'

/** The links that open the app (src/shared/appLinks.ts), on the activity that the launcher opens. */
export function ensureLinks(xml) {
  if (xml.includes(LINKS_MARKER)) return xml
  return xml.replace(
    /(<category android:name="android\.intent\.category\.LAUNCHER" \/>\s*<\/intent-filter>\n)/,
    `$1
            <!-- ${LINKS_MARKER} (generated by scripts/patch-android.mjs): nocturne://open?… (src/shared/appLinks.ts) -->
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="nocturne" android:host="open" />
            </intent-filter>
`
  )
}

export const AUTO_MARKER = 'nocturne:android-auto'
export const RECEIVER_MARKER = 'nocturne:media-button-receiver'
export const AUTO_DESC_RESOURCE = '@xml/automotive_app_desc'

const MEDIA_SERVICE_BLOCK = `        <!-- ${MEDIA_SERVICE_MARKER} (generated by scripts/patch-android.mjs) -->
        <service
            android:name="${MEDIA_SERVICE_CLASS}"
            android:exported="true"
            android:foregroundServiceType="mediaPlayback">
            <intent-filter>
                <action android:name="androidx.media3.session.MediaLibraryService" />
                <action android:name="androidx.media3.session.MediaSessionService" />
                <action android:name="android.media.browse.MediaBrowserService" />
            </intent-filter>
        </service>
        <!-- ${RECEIVER_MARKER}: lets the system resume the last session (media resumption card, headset / car play after a reboot) -->
        <receiver
            android:name="androidx.media3.session.MediaButtonReceiver"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MEDIA_BUTTON" />
            </intent-filter>
        </receiver>
        <!-- ${AUTO_MARKER}: tells Android Auto this app is a media app (res/xml/automotive_app_desc.xml) -->
        <meta-data
            android:name="com.google.android.gms.car.application"
            android:resource="${AUTO_DESC_RESOURCE}" />
`

const MEDIA_SERVICE_RE = new RegExp(
  `[ \\t]*<!-- ${MEDIA_SERVICE_MARKER}[\\s\\S]*?</service>\\n(?:[ \\t]*<!-- ${RECEIVER_MARKER}[\\s\\S]*?</receiver>\\n)?(?:[ \\t]*<!-- ${AUTO_MARKER}[\\s\\S]*?/>\\n)?`
)

/**
 * Declares the Media3 MediaLibraryService: the media session behind the system controls AND the browse
 * service Android Auto binds to (exported; foreground type mediaPlayback for Android 14+), plus the
 * Android Auto media-app meta-data. An older declaration written by this script is upgraded in place;
 * a hand-written one (no marker) is left alone.
 */
export function ensureMediaService(xml) {
  const cls = MEDIA_SERVICE_CLASS.replace(/\./g, '\\.')
  const declared = new RegExp(`<service\\b[^>]*android:name="(?:${APP_ID.replace(/\./g, '\\.')})?${cls}"`)
  if (xml.includes(MEDIA_SERVICE_MARKER)) return xml.replace(MEDIA_SERVICE_RE, () => MEDIA_SERVICE_BLOCK)
  if (declared.test(xml)) return xml
  if (!/<\/application>/.test(xml)) return xml
  return xml.replace(/([ \t]*)<\/application>/, (m) => `${MEDIA_SERVICE_BLOCK}${m}`)
}

// ---------------------------------------------------------------------------
// Offline downloads (Media3 DownloadService)
// ---------------------------------------------------------------------------

export const DOWNLOAD_SERVICE_CLASS = '.media.NocturneDownloadService'
export const DOWNLOAD_SERVICE_MARKER = 'nocturne:download-service'

const DOWNLOAD_SERVICE_BLOCK = `        <!-- ${DOWNLOAD_SERVICE_MARKER} (generated by scripts/patch-android.mjs): offline downloads keep going with the app closed -->
        <service
            android:name="${DOWNLOAD_SERVICE_CLASS}"
            android:exported="false"
            android:foregroundServiceType="dataSync" />
        <!-- JobScheduler entry of the downloads' requirements scheduler (restarts the service when Wi-Fi returns / after a reboot) -->
        <service
            android:name="androidx.media3.exoplayer.scheduler.PlatformScheduler$PlatformSchedulerService"
            android:exported="true"
            android:permission="android.permission.BIND_JOB_SERVICE" />
        <!-- /${DOWNLOAD_SERVICE_MARKER} -->
`

const DOWNLOAD_SERVICE_RE = new RegExp(`[ \\t]*<!-- ${DOWNLOAD_SERVICE_MARKER}[\\s\\S]*?<!-- /${DOWNLOAD_SERVICE_MARKER} -->\\n`)

/** Declares the downloads foreground service (dataSync type for Android 14+); upgraded in place. */
export function ensureDownloadService(xml) {
  if (xml.includes(DOWNLOAD_SERVICE_MARKER)) return xml.replace(DOWNLOAD_SERVICE_RE, () => DOWNLOAD_SERVICE_BLOCK)
  if (!/<\/application>/.test(xml)) return xml
  return xml.replace(/([ \t]*)<\/application>/, (m) => `${DOWNLOAD_SERVICE_BLOCK}${m}`)
}

export const PUSH_SERVICE_MARKER = 'nocturne:push-service'

const PUSH_SERVICE_BLOCK = `        <!-- ${PUSH_SERVICE_MARKER} (generated by scripts/patch-android.mjs): messages of friends with the app closed -->
        <service
            android:name=".push.NocturnePushService"
            android:exported="false">
            <intent-filter>
                <action android:name="org.unifiedpush.android.connector.PUSH_EVENT" />
            </intent-filter>
        </service>
        <!-- /${PUSH_SERVICE_MARKER} -->
`

const PUSH_SERVICE_RE = new RegExp(`[ \\t]*<!-- ${PUSH_SERVICE_MARKER}[\\s\\S]*?<!-- /${PUSH_SERVICE_MARKER} -->\\n`)

/** Declares the service that receives Web Push; upgraded in place. */
export function ensurePushService(xml) {
  if (xml.includes(PUSH_SERVICE_MARKER)) return xml.replace(PUSH_SERVICE_RE, () => PUSH_SERVICE_BLOCK)
  if (!/<\/application>/.test(xml)) return xml
  return xml.replace(/([ \t]*)<\/application>/, (m) => `${PUSH_SERVICE_BLOCK}${m}`)
}

// ---------------------------------------------------------------------------
// Home-screen widgets
// ---------------------------------------------------------------------------

export const WIDGETS_MARKER = 'nocturne:widgets'
export const WIDGET_PACKAGE = '.widget'
/** The AppWidgetProviders: manifest class, provider-info xml (res/xml/<xml>.xml), label and size. */
export const WIDGETS = [
  { cls: 'SmallWidgetProvider', xml: 'nocturne_widget_small', label: 'widget_small_label', size: 'small' },
  { cls: 'MediumWidgetProvider', xml: 'nocturne_widget_medium', label: 'widget_medium_label', size: 'medium' },
  { cls: 'LargeWidgetProvider', xml: 'nocturne_widget_large', label: 'widget_large_label', size: 'large' },
  { cls: 'LyricsWidgetProvider', xml: 'nocturne_widget_lyrics', label: 'widget_lyrics_label', size: 'lyrics' }
]
export const WIDGET_CONFIG_CLASS = `${WIDGET_PACKAGE}.WidgetConfigActivity`
export const WIDGET_ACTION_CLASS = `${WIDGET_PACKAGE}.WidgetActionReceiver`

const WIDGET_BLOCK = `        <!-- ${WIDGETS_MARKER} (generated by scripts/patch-android.mjs): home-screen widgets, their configuration screen and the heart-button receiver -->
${WIDGETS.map(
  (w) => `        <receiver
            android:name="${WIDGET_PACKAGE}.${w.cls}"
            android:exported="true"
            android:label="@string/${w.label}">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_UPDATE" />
            </intent-filter>
            <meta-data
                android:name="android.appwidget.provider"
                android:resource="@xml/${w.xml}" />
        </receiver>`
).join('\n')}
        <activity
            android:name="${WIDGET_CONFIG_CLASS}"
            android:exported="true"
            android:theme="@style/Theme.Nocturne.WidgetConfig">
            <intent-filter>
                <action android:name="android.appwidget.action.APPWIDGET_CONFIGURE" />
            </intent-filter>
        </activity>
        <receiver
            android:name="${WIDGET_ACTION_CLASS}"
            android:exported="false" />
        <!-- /${WIDGETS_MARKER} -->
`

const WIDGETS_RE = new RegExp(`[ \\t]*<!-- ${WIDGETS_MARKER}[\\s\\S]*?<!-- /${WIDGETS_MARKER} -->\\n`)

/** Declares the widget providers, their configure activity and the action receiver (once; upgraded in place). */
export function ensureWidgets(xml) {
  if (xml.includes(WIDGETS_MARKER)) return xml.replace(WIDGETS_RE, () => WIDGET_BLOCK)
  if (!/<\/application>/.test(xml)) return xml
  return xml.replace(/([ \t]*)<\/application>/, (m) => `${WIDGET_BLOCK}${m}`)
}

/** res/xml/nocturne_widget_<size>.xml: AppWidgetProviderInfo (sizes in launcher cells: 2x1, 4x2, 4x4, lyrics 4x3). */
export function widgetProviderXml(size) {
  const w = WIDGETS.find((x) => x.size === size)
  if (!w) throw new Error(`Unknown widget size: ${size}`)
  const dims = {
    small: { minW: 110, minH: 40, rW: 40, rH: 40, cw: 2, ch: 1 },
    medium: { minW: 250, minH: 110, rW: 110, rH: 40, cw: 4, ch: 2 },
    large: { minW: 250, minH: 250, rW: 180, rH: 110, cw: 4, ch: 4 },
    lyrics: { minW: 250, minH: 180, rW: 180, rH: 90, cw: 4, ch: 3 }
  }[size]
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by scripts/patch-android.mjs. ${size} home-screen widget (${dims.cw}x${dims.ch} cells). -->
<appwidget-provider xmlns:android="http://schemas.android.com/apk/res/android"
    android:minWidth="${dims.minW}dp"
    android:minHeight="${dims.minH}dp"
    android:minResizeWidth="${dims.rW}dp"
    android:minResizeHeight="${dims.rH}dp"
    android:targetCellWidth="${dims.cw}"
    android:targetCellHeight="${dims.ch}"
    android:updatePeriodMillis="0"
    android:initialLayout="@layout/widget_${size}"
    android:previewLayout="@layout/widget_preview_${size}"
    android:previewImage="@drawable/widget_preview_${size}"
    android:description="@string/widget_${size}_description"
    android:resizeMode="horizontal|vertical"
    android:widgetCategory="home_screen"
    android:configure="es.alexcloudweb.nocturne${WIDGET_CONFIG_CLASS}"
    android:widgetFeatures="reconfigurable|configuration_optional" />
`
}

// ---------------------------------------------------------------------------
// Share to Instagram stories (FileProvider + package visibility)
// ---------------------------------------------------------------------------

export const INSTAGRAM_PACKAGE = 'com.instagram.android'
export const STORIES_CACHE_PATH_NAME = 'nocturne_stories'
export const FILE_PROVIDER_CLASS = 'androidx.core.content.FileProvider'

const FILE_PROVIDER_BLOCK = `        <!-- nocturne:file-provider (generated by scripts/patch-android.mjs): content:// URIs for the cached share images (Instagram story stickers) -->
        <provider
            android:name="${FILE_PROVIDER_CLASS}"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
`

/** Declares the FileProvider (Capacitor's template already has one: then it is left untouched). */
export function ensureFileProvider(xml) {
  if (xml.includes(FILE_PROVIDER_CLASS)) return xml
  if (!/<\/application>/.test(xml)) return xml
  return xml.replace(/([ \t]*)<\/application>/, (m) => `${FILE_PROVIDER_BLOCK}${m}`)
}

/** res/xml/file_paths.xml: makes sure the cache `stories/` folder (sticker PNGs) can be exposed. */
export function patchFilePaths(xml) {
  const entry = `<cache-path name="${STORIES_CACHE_PATH_NAME}" path="stories/" />`
  if (!xml || !/<paths\b/.test(xml)) {
    return `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    ${entry}
</paths>
`
  }
  if (xml.includes(`name="${STORIES_CACHE_PATH_NAME}"`)) return xml
  return xml.replace(/([ \t]*)<\/paths>/, (m, ind) => `${ind}    ${entry}\n${m}`)
}

/** Android 11+ package visibility: lets the app see (and start) Instagram. Idempotent. */
export function ensureInstagramQueries(xml) {
  if (new RegExp(`<queries>[\\s\\S]*<package\\s+android:name="${INSTAGRAM_PACKAGE.replace(/\./g, '\\.')}"`).test(xml)) return xml
  const pkg = `<package android:name="${INSTAGRAM_PACKAGE}" />`
  if (/<queries>/.test(xml)) return xml.replace(/([ \t]*)<\/queries>/, (m, ind) => `${ind}    ${pkg}\n${m}`)
  if (!/<application\b/.test(xml)) return xml
  return xml.replace(/([ \t]*)<application\b/, (m, ind) => `${ind}<queries>\n${ind}    ${pkg}\n${ind}</queries>\n\n${m}`)
}

// ---------------------------------------------------------------------------
// Watches and other remote controls (package visibility)
// ---------------------------------------------------------------------------

export const NOTIFICATION_LISTENER_ACTION = 'android.service.notification.NotificationListenerService'

/**
 * Media3 only obeys a remote control (a watch's companion app, a widget) whose package it can see: a hidden
 * one counts as untrusted and its pause and previous are dropped. Those apps are the ones with a
 * notification listener, so only they are made visible. Idempotent.
 */
export function ensureMediaControllerQueries(xml) {
  const block = /<queries>[\s\S]*?<\/queries>/.exec(xml)
  if (block?.[0].includes(NOTIFICATION_LISTENER_ACTION)) return xml
  const intent = (ind) => `${ind}    <intent>\n${ind}        <action android:name="${NOTIFICATION_LISTENER_ACTION}" />\n${ind}    </intent>\n`
  if (block) return xml.replace(/([ \t]*)<\/queries>/, (m, ind) => `${intent(ind)}${m}`)
  if (!/<application\b/.test(xml)) return xml
  return xml.replace(/([ \t]*)<application\b/, (m, ind) => `${ind}<queries>\n${intent(ind)}${ind}</queries>\n\n${m}`)
}

// ---------------------------------------------------------------------------
// res/xml/automotive_app_desc.xml (Android Auto)
// ---------------------------------------------------------------------------

export function automotiveAppDesc() {
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by scripts/patch-android.mjs. Declares Nocturne as an Android Auto media app. -->
<automotiveApp>
    <uses name="media" />
</automotiveApp>
`
}

// ---------------------------------------------------------------------------
// res/xml/network_security_config.xml
// ---------------------------------------------------------------------------

const HOST_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i

/** Parses "a, b" into validated hostnames; throws on anything that is not a plain host/IPv4. */
export function parseLanHosts(raw) {
  if (!raw) return []
  const hosts = raw.split(',').map((h) => h.trim()).filter(Boolean)
  for (const h of hosts) if (!HOST_PATTERN.test(h)) throw new Error(`Invalid host in NOCTURNE_LAN_HOSTS: "${h}"`)
  return [...new Set(hosts)]
}

export function networkSecurityConfig(lanHosts = []) {
  const domains = lanHosts.length
    ? `
    <!-- Development only: plain-http hosts enabled through NOCTURNE_LAN_HOSTS. -->
    <domain-config cleartextTrafficPermitted="true">
${lanHosts.map((h) => `        <domain includeSubdomains="false">${h}</domain>`).join('\n')}
    </domain-config>
`
    : `
    <!--
      Cleartext (http) is disabled for every host. To talk to a server on your LAN while
      developing, re-run the patch with the host listed, e.g.

          NOCTURNE_LAN_HOSTS=192.168.1.50 npm run android:sync

      which adds a cleartext-permitted domain-config entry for just that host
      (and lets capacitor.config.ts relax mixed-content blocking for that build).
      Prefer HTTPS with a real certificate for anything beyond a quick test.
    -->
`
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by scripts/patch-android.mjs. Do not edit; change the script instead. -->
<network-security-config>
    <base-config cleartextTrafficPermitted="false">
        <trust-anchors>
            <certificates src="system" />
        </trust-anchors>
    </base-config>
${domains}</network-security-config>
`
}

// ---------------------------------------------------------------------------
// app/build.gradle
// ---------------------------------------------------------------------------

const SIGNING_CONFIG_BLOCK = `    // nocturne:signing-config-begin
    // Release signing is read from the environment so no secret ever lands in the repo.
    // Set all four NOCTURNE_* variables (keystore path must be absolute) to sign; otherwise
    // assembleRelease produces an unsigned APK.
    signingConfigs {
        release {
            def keystorePath = System.getenv('NOCTURNE_KEYSTORE')
            if (keystorePath) {
                storeFile file(keystorePath)
                storePassword System.getenv('NOCTURNE_KEYSTORE_PASSWORD')
                keyAlias System.getenv('NOCTURNE_KEY_ALIAS')
                keyPassword System.getenv('NOCTURNE_KEY_PASSWORD')
            }
        }
    }
    // nocturne:signing-config-end
`

const SIGNING_USE_BLOCK = `            // nocturne:signing-use-begin
            if (System.getenv('NOCTURNE_KEYSTORE')) {
                signingConfig signingConfigs.release
            }
            // nocturne:signing-use-end
`

const MEDIA3_BLOCK = `    // nocturne:media3-begin
    // AndroidX Media3 session: system media controls (notification shade, lock screen, Now Bar).
    implementation "androidx.media3:media3-session:${MEDIA3_VERSION}"
    implementation "androidx.media3:media3-common:${MEDIA3_VERSION}"
    // ExoPlayer plays inside the MediaLibraryService (also the Android Auto backend); datasource resolves signed stream URLs.
    implementation "androidx.media3:media3-exoplayer:${MEDIA3_VERSION}"
    implementation "androidx.media3:media3-datasource:${MEDIA3_VERSION}"
    // nocturne:media3-end
`

const WORK_BLOCK = `    // nocturne:work-begin
    // AndroidX WorkManager: periodic "new version available" check that runs with the app closed.
    implementation "androidx.work:work-runtime:${WORK_VERSION}"
    // nocturne:work-end
`

const PALETTE_BLOCK = `    // nocturne:palette-begin
    // AndroidX Palette: adaptive widget colours from the current cover.
    implementation "androidx.palette:palette:${PALETTE_VERSION}"
    // nocturne:palette-end
`

const PUSH_BLOCK = `    // nocturne:push-begin
    // Web Push through Google Play services, without a Firebase project (Apache 2.0).
    implementation "org.unifiedpush.android:connector:${PUSH_CONNECTOR_VERSION}"
    implementation "org.unifiedpush.android:embedded-fcm-distributor:${PUSH_DISTRIBUTOR_VERSION}"
    // nocturne:push-end
`

export function patchBuildGradle(gradle, { versionName, versionCode } = {}) {
  let out = gradle

  if (versionCode !== undefined) out = out.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  if (versionName !== undefined) out = out.replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`)

  // WebView app: nothing to shrink. R8 would only risk stripping Capacitor plugin classes.
  out = out.replace(/minifyEnabled\s+true/g, 'minifyEnabled false')
  if (!/minifyEnabled/.test(out)) {
    out = out.replace(/(buildTypes\s*\{\s*release\s*\{\n)/, `$1            minifyEnabled false\n`)
  }

  const configRe = /[ \t]*\/\/ nocturne:signing-config-begin[\s\S]*?\/\/ nocturne:signing-config-end\n/
  if (configRe.test(out)) out = out.replace(configRe, () => SIGNING_CONFIG_BLOCK)
  else out = out.replace(/^([ \t]*)buildTypes\s*\{/m, (m) => `${SIGNING_CONFIG_BLOCK}    ${m.trimStart()}`)

  const useRe = /[ \t]*\/\/ nocturne:signing-use-begin[\s\S]*?\/\/ nocturne:signing-use-end\n/
  if (useRe.test(out)) out = out.replace(useRe, () => SIGNING_USE_BLOCK)
  else out = out.replace(/(buildTypes\s*\{\s*release\s*\{\n)/, (m) => `${m}${SIGNING_USE_BLOCK}`)

  const media3Re = /[ \t]*\/\/ nocturne:media3-begin[\s\S]*?\/\/ nocturne:media3-end\n/
  if (media3Re.test(out)) out = out.replace(media3Re, () => MEDIA3_BLOCK)
  else out = out.replace(/^dependencies\s*\{[ \t]*\n/m, (m) => `${m}${MEDIA3_BLOCK}`)

  const workRe = /[ \t]*\/\/ nocturne:work-begin[\s\S]*?\/\/ nocturne:work-end\n/
  if (workRe.test(out)) out = out.replace(workRe, () => WORK_BLOCK)
  else if (media3Re.test(out)) out = out.replace(media3Re, (m) => `${m}${WORK_BLOCK}`)
  else out = out.replace(/^dependencies\s*\{[ \t]*\n/m, (m) => `${m}${WORK_BLOCK}`)

  const paletteRe = /[ \t]*\/\/ nocturne:palette-begin[\s\S]*?\/\/ nocturne:palette-end\n/
  if (paletteRe.test(out)) out = out.replace(paletteRe, () => PALETTE_BLOCK)
  else if (workRe.test(out)) out = out.replace(workRe, (m) => `${m}${PALETTE_BLOCK}`)
  else out = out.replace(/^dependencies\s*\{[ \t]*\n/m, (m) => `${m}${PALETTE_BLOCK}`)

  const pushRe = /[ \t]*\/\/ nocturne:push-begin[\s\S]*?\/\/ nocturne:push-end\n/
  if (pushRe.test(out)) out = out.replace(pushRe, () => PUSH_BLOCK)
  else out = out.replace(paletteRe, (m) => `${m}${PUSH_BLOCK}`)

  return out
}

/**
 * Derives a monotonically increasing versionCode from a semver string, leaving
 * room for pre-releases so they always sort below their own release:
 *
 *   code = (major·1e6 + minor·1e3 + patch)·100 + suffix
 *   suffix = 99 for a release; for `alpha.N` 1+N, `beta.N` 33+N, `rc.N` 65+N
 *            (N capped at 31; other labels count as alpha).
 *
 * So 1.0.4-alpha.2 < 1.0.4-beta.1 < 1.0.4-rc.1 < 1.0.4 < 1.0.5-beta.1, and every
 * code is larger than the old scheme's (≤ 2000999999 / 100), so devices that
 * installed an old-scheme build can still update.
 */
export function versionCodeFor(version, override) {
  if (override !== undefined && override !== '') {
    const n = Number(override)
    if (!Number.isInteger(n) || n < 1 || n > 2_100_000_000) throw new Error(`Invalid NOCTURNE_VERSION_CODE: ${override}`)
    return n
  }
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(String(version).trim())
  if (!m) throw new Error(`Cannot derive versionCode from version "${version}"`)
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (minor > 999 || patch > 999 || major > 20) throw new Error(`Version out of range: ${version}`)
  let suffix = 99
  if (m[4]) {
    const [label, num] = m[4].split('.')
    const base = label === 'rc' ? 65 : label === 'beta' ? 33 : 1
    const n = Math.min(31, Math.max(0, parseInt(num ?? '0', 10) || 0))
    suffix = base + n
  }
  return (major * 1_000_000 + minor * 1_000 + patch) * 100 + suffix
}

// ---------------------------------------------------------------------------
// res/values/*.xml
// ---------------------------------------------------------------------------

/** Adds `<item>`s that are missing from the named <style>; existing items are overwritten. */
export function ensureStyleItems(xml, styleName, items) {
  const re = new RegExp(`(<style\\s+name="${styleName.replace(/\./g, '\\.')}"[^>]*>)([\\s\\S]*?)(</style>)`)
  return xml.replace(re, (_all, open, body, close) => {
    let b = body
    for (const [name, value] of Object.entries(items)) {
      const itemRe = new RegExp(`[ \\t]*<item\\s+name="${name.replace(/[.:]/g, '\\$&')}">[^<]*</item>\\n?`)
      b = b.replace(itemRe, '')
    }
    b = b.replace(/\s+$/, '\n')
    for (const [name, value] of Object.entries(items)) b += `        <item name="${name}">${value}</item>\n`
    return `${open}${b}    ${close}`
  })
}

export function patchStyles(xml) {
  let out = xml
  const surface = {
    'android:windowBackground': '@color/nocturne_background',
    'android:colorBackground': '@color/nocturne_background',
    'android:navigationBarColor': '@color/nocturne_background',
    'android:statusBarColor': '@color/nocturne_background',
    // Dark surface: always draw light system-bar icons, whatever the system theme is.
    'android:windowLightStatusBar': 'false',
    'android:windowLightNavigationBar': 'false'
  }
  out = ensureStyleItems(out, 'AppTheme', surface)
  out = ensureStyleItems(out, 'AppTheme.NoActionBar', surface)
  out = ensureStyleItems(out, 'AppTheme.NoActionBarLaunch', {
    'android:background': '@color/nocturne_background',
    windowSplashScreenBackground: '@color/nocturne_background',
    postSplashScreenTheme: '@style/AppTheme.NoActionBar'
  })
  return out
}

export function nocturneColors() {
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by scripts/patch-android.mjs. -->
<resources>
    <color name="nocturne_background">${BACKGROUND}</color>
    <color name="colorPrimary">${BACKGROUND}</color>
    <color name="colorPrimaryDark">${BACKGROUND}</color>
    <color name="colorAccent">#8fb4ff</color>
</resources>
`
}

/** Sets the adaptive-icon plate colour. */
export function patchLauncherBackground(xml) {
  return xml.replace(/(<color\s+name="ic_launcher_background">)[^<]*(<\/color>)/, `$1${ICON_PLATE}$2`)
}

// ---------------------------------------------------------------------------
// MainActivity.java
// ---------------------------------------------------------------------------

export const MAIN_ACTIVITY_MARKER = 'nocturne:notification-permission'
export const MEDIA_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.media.NocturneMediaPlugin;'
export const MEDIA_PLUGIN_REGISTER = 'registerPlugin(NocturneMediaPlugin.class);'
export const UPDATES_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.updates.NocturneUpdatesPlugin;'
export const UPDATES_PLUGIN_REGISTER = 'registerPlugin(NocturneUpdatesPlugin.class);'
export const DIAG_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.diag.NocturneDiagPlugin;'
export const DIAG_PLUGIN_REGISTER = 'registerPlugin(NocturneDiagPlugin.class);'
export const SHARE_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.share.NocturneSharePlugin;'
export const SHARE_PLUGIN_REGISTER = 'registerPlugin(NocturneSharePlugin.class);'
export const OFFLINE_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.media.NocturneOfflinePlugin;'
export const OFFLINE_PLUGIN_REGISTER = 'registerPlugin(NocturneOfflinePlugin.class);'
export const PUSH_PLUGIN_IMPORT = 'import es.alexcloudweb.nocturne.push.NocturnePushPlugin;'
export const PUSH_PLUGIN_REGISTER = 'registerPlugin(NocturnePushPlugin.class);'

/** App-local Capacitor plugins, registered in this order before super.onCreate. */
export const APP_PLUGINS = [
  { importLine: MEDIA_PLUGIN_IMPORT, register: MEDIA_PLUGIN_REGISTER },
  { importLine: UPDATES_PLUGIN_IMPORT, register: UPDATES_PLUGIN_REGISTER },
  { importLine: DIAG_PLUGIN_IMPORT, register: DIAG_PLUGIN_REGISTER },
  { importLine: SHARE_PLUGIN_IMPORT, register: SHARE_PLUGIN_REGISTER },
  { importLine: OFFLINE_PLUGIN_IMPORT, register: OFFLINE_PLUGIN_REGISTER },
  { importLine: PUSH_PLUGIN_IMPORT, register: PUSH_PLUGIN_REGISTER }
]

/**
 * Android 13+ needs a runtime grant of POST_NOTIFICATIONS before the media
 * notification (lock-screen / shade controls) becomes visible, so the activity asks.
 * It also registers the app-local NocturneMedia, NocturneUpdates, NocturneDiag and NocturneShare plugins (local plugins are not
 * auto-registered by `cap sync`; registration must happen before super.onCreate).
 */
export function mainActivityJava(packageName = 'es.alexcloudweb.nocturne') {
  return `package ${packageName};

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
${MEDIA_PLUGIN_IMPORT}
${UPDATES_PLUGIN_IMPORT}
${DIAG_PLUGIN_IMPORT}
${SHARE_PLUGIN_IMPORT}
${OFFLINE_PLUGIN_IMPORT}
${PUSH_PLUGIN_IMPORT}

public class MainActivity extends BridgeActivity {
    // ${MAIN_ACTIVITY_MARKER} (generated by scripts/patch-android.mjs)
    private static final int REQUEST_POST_NOTIFICATIONS = 1001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Opened again from the recent apps, it comes with the intent of last time: that link has already been used.
        Intent intent = getIntent();
        boolean again = savedInstanceState != null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        if (again && intent.getData() != null && "nocturne".equals(intent.getData().getScheme())) intent.setData(null);
        ${MEDIA_PLUGIN_REGISTER}
        ${UPDATES_PLUGIN_REGISTER}
        ${DIAG_PLUGIN_REGISTER}
        ${SHARE_PLUGIN_REGISTER}
        ${OFFLINE_PLUGIN_REGISTER}
        ${PUSH_PLUGIN_REGISTER}
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQUEST_POST_NOTIFICATIONS);
        }
    }
}
`
}

/**
 * Adds one app-local plugin registration (right before super.onCreate) and its import (after the
 * last import) to an activity that has an onCreate calling super. Already registered: unchanged.
 */
export function ensurePluginRegistered(java, { importLine, register }) {
  if (java.includes(register)) return java
  const superCall = /^([ \t]*)super\.onCreate\(\s*savedInstanceState\s*\);/m
  if (!superCall.test(java)) return java
  let out = java.replace(superCall, (m, indent) => `${indent}${register}\n${m}`)
  if (!out.includes(importLine)) {
    const imports = [...out.matchAll(/^import\s+[\w.]+(?:\.\*)?;[ \t]*\n/gm)]
    const last = imports[imports.length - 1]
    if (last) {
      const at = last.index + last[0].length
      out = `${out.slice(0, at)}${importLine}\n${out.slice(at)}`
    } else {
      out = out.replace(/^(\s*package\s+[\w.]+\s*;[ \t]*\n)/m, `$1\n${importLine}\n`)
    }
  }
  return out
}

/** Adds the NocturneMedia plugin registration to an activity that has an onCreate calling super. */
export function ensureMediaPluginRegistered(java) {
  return ensurePluginRegistered(java, APP_PLUGINS[0])
}

/** Registers every app-local plugin (NocturneMedia, NocturneUpdates) in APP_PLUGINS order. */
export function ensureAppPluginsRegistered(java) {
  return APP_PLUGINS.reduce((out, plugin) => ensurePluginRegistered(out, plugin), java)
}

/**
 * Replaces the stock empty activity; an already patched file only gets the app-local plugin
 * registrations added (if missing). A customised activity without the marker is left alone.
 */
export function patchMainActivity(java) {
  if (java.includes(MAIN_ACTIVITY_MARKER)) return ensureAppPluginsRegistered(java)
  const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(java)?.[1]
  const stock = /public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{\s*\}/.test(java)
  return stock && pkg ? mainActivityJava(pkg) : java
}

// ---------------------------------------------------------------------------
// Launcher icons
// ---------------------------------------------------------------------------

export const DENSITIES = {
  mdpi: { legacy: 48, foreground: 108 },
  hdpi: { legacy: 72, foreground: 162 },
  xhdpi: { legacy: 96, foreground: 216 },
  xxhdpi: { legacy: 144, foreground: 324 },
  xxxhdpi: { legacy: 192, foreground: 432 }
}

/** Every launcher PNG the project needs, as { path (relative to res/), size, kind }. */
export function iconPlan() {
  const plan = []
  for (const [density, { legacy, foreground }] of Object.entries(DENSITIES)) {
    plan.push({ path: `mipmap-${density}/ic_launcher.png`, size: legacy, kind: 'square' })
    plan.push({ path: `mipmap-${density}/ic_launcher_round.png`, size: legacy, kind: 'round' })
    plan.push({ path: `mipmap-${density}/ic_launcher_foreground.png`, size: foreground, kind: 'foreground' })
    plan.push({ path: `mipmap-${density}/ic_launcher_background.png`, size: foreground, kind: 'background' })
    plan.push({ path: `mipmap-${density}/ic_launcher_monochrome.png`, size: foreground, kind: 'monochrome' })
  }
  return plan
}

/** Layer sources (single source of truth: resources/icon/*.svg, 1024 viewBox). */
export const ICON_SOURCES = {
  square: 'icon.svg',
  foreground: 'foreground.svg',
  background: 'background.svg',
  monochrome: 'mono.svg'
}

const dataUri = (png) => `data:image/png;base64,${png.toString('base64')}`

/** Round legacy icon: circle-clipped background + foreground scaled x1.12 (1024 viewBox). */
export function roundSvg(backgroundPng, foregroundPng) {
  const img = (png) => `<image href="${dataUri(png)}" width="1024" height="1024"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><clipPath id="round"><circle cx="512" cy="512" r="512"/></clipPath><g clip-path="url(#round)">${img(backgroundPng)}<g transform="translate(512 512) scale(1.12) translate(-512 -512)">${img(foregroundPng)}</g></g></svg>`
}

async function writeIfChanged(file, content) {
  let prev = null
  try {
    prev = await readFile(file)
  } catch {
    /* new file */
  }
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  if (prev && prev.equals(next)) return false
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, next)
  return true
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export async function patchProject({ androidDir = join(ROOT, 'android'), check = false, env = process.env } = {}) {
  const main = join(androidDir, 'app/src/main')
  const res = join(main, 'res')
  if (!existsSync(join(main, 'AndroidManifest.xml'))) {
    throw new Error(`No Android project at ${androidDir}. Run "npm run android:add" first.`)
  }
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const lanHosts = parseLanHosts(env.NOCTURNE_LAN_HOSTS)
  const changed = []
  const apply = async (file, produce) => {
    const prev = existsSync(file) ? await readFile(file, 'utf8') : ''
    const next = produce(prev)
    if (check) {
      if (prev !== next) changed.push(file)
      return
    }
    if (await writeIfChanged(file, next)) changed.push(file)
  }

  await apply(join(main, 'AndroidManifest.xml'), patchManifest)
  await apply(join(res, 'xml/network_security_config.xml'), () => networkSecurityConfig(lanHosts))
  await apply(join(res, 'xml/automotive_app_desc.xml'), () => automotiveAppDesc())
  await apply(join(res, 'xml/file_paths.xml'), patchFilePaths)
  for (const w of WIDGETS) await apply(join(res, `xml/${w.xml}.xml`), () => widgetProviderXml(w.size))
  await apply(join(res, 'values/nocturne_colors.xml'), () => nocturneColors())
  await apply(join(res, 'values/styles.xml'), patchStyles)
  await apply(join(res, 'values/ic_launcher_background.xml'), patchLauncherBackground)
  const activity = join(main, 'java', ...APP_ID.split('.'), 'MainActivity.java')
  if (existsSync(activity)) await apply(activity, patchMainActivity)
  await apply(join(androidDir, 'app/build.gradle'), (g) =>
    patchBuildGradle(g, {
      versionName: pkg.version,
      versionCode: versionCodeFor(pkg.version, env.NOCTURNE_VERSION_CODE)
    })
  )

  // Launcher icons, rasterized from resources/icon/*.svg (same icon.svg as the desktop icons).
  const { readIcon, renderPng } = await import('./make-icons.mjs')
  const svgs = {}
  for (const [kind, name] of Object.entries(ICON_SOURCES)) svgs[kind] = await readIcon(name)
  const roundSource = roundSvg(renderPng(svgs.background, 1024), renderPng(svgs.foreground, 1024))
  const sources = { ...svgs, round: roundSource }
  for (const { path, size, kind } of iconPlan()) {
    const file = join(res, path)
    const png = renderPng(sources[kind], size)
    if (check) {
      const prev = existsSync(file) ? await readFile(file) : null
      if (!prev || !prev.equals(png)) changed.push(file)
    } else if (await writeIfChanged(file, png)) changed.push(file)
  }
  return { changed, lanHosts }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check')
  patchProject({ check }).then(
    ({ changed, lanHosts }) => {
      if (lanHosts.length) {
        console.warn(`WARNING: cleartext http enabled for: ${lanHosts.join(', ')} (development builds only).`)
      }
      const rel = (f) => f.replace(`${ROOT}/`, '')
      if (changed.length === 0) console.log('android: already patched, no changes.')
      else {
        console.log(`android: ${check ? 'would change' : 'patched'} ${changed.length} file(s):`)
        for (const f of changed) console.log(`  ${rel(f)}`)
      }
      if (check && changed.length) process.exit(1)
    },
    (err) => {
      console.error(`patch-android failed: ${err.message}`)
      process.exit(1)
    }
  )
}
