package com.bulletmcp.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {

    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final long PROGRESS_THROTTLE_MS = 100L;
    private static final long MAX_APK_BYTES = 200L * 1024L * 1024L;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloading = new AtomicBoolean(false);

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        Context context = getContext();
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long versionCode = getVersionCode(info);
            JSObject result = new JSObject();
            result.put("versionName", info.versionName != null ? info.versionName : "");
            result.put("versionCode", versionCode);
            call.resolve(result);
        } catch (PackageManager.NameNotFoundException e) {
            call.reject("Unable to read installed app version", e);
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String urlString = call.getString("url");
        String token = call.getString("token");
        String expectedSha256 = call.getString("expectedSha256");
        String version = call.getString("version", "latest");

        if (urlString == null || urlString.trim().isEmpty()) {
            call.reject("APK download URL is required");
            return;
        }
        if (expectedSha256 == null || !expectedSha256.trim().matches("(?i)^[0-9a-f]{64}$")) {
            call.reject("A valid expectedSha256 digest is required");
            return;
        }

        final long expectedSize;
        try {
            expectedSize = parseExpectedSize(call);
        } catch (IllegalArgumentException e) {
            call.reject(e.getMessage());
            return;
        }

        final String normalizedUrl = urlString.trim();
        final URL parsedUrl;
        try {
            parsedUrl = new URL(normalizedUrl);
            String protocol = parsedUrl.getProtocol();
            if (!"http".equalsIgnoreCase(protocol) && !"https".equalsIgnoreCase(protocol)) {
                call.reject("APK download URL must use http or https");
                return;
            }
        } catch (IOException e) {
            call.reject("Invalid APK download URL", e);
            return;
        }

        if (!downloading.compareAndSet(false, true)) {
            call.reject("An update download is already in progress");
            return;
        }

        final String normalizedSha256 = expectedSha256.trim().toLowerCase(Locale.US);
        final String safeVersion = sanitizeVersion(version);

        executor.execute(() -> {
            File tmpFile = null;
            HttpURLConnection connection = null;
            try {
                Context context = getContext();
                File updatesDir = new File(context.getCacheDir(), "updates");
                if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                    throw new IOException("Unable to create updates cache directory");
                }

                File apkFile = new File(updatesDir, "bullet-" + safeVersion + ".apk");
                long verifiedSize;
                long cachedLength = apkFile.isFile() ? apkFile.length() : -1L;
                boolean cacheMatchesSize = cachedLength > 0L
                    && cachedLength <= MAX_APK_BYTES
                    && (expectedSize <= 0L || cachedLength == expectedSize);

                if (cacheMatchesSize && matchesSha256(apkFile, normalizedSha256)) {
                    verifiedSize = cachedLength;
                } else {
                    clearDirectory(updatesDir);
                    tmpFile = new File(updatesDir, "bullet-" + safeVersion + ".apk.tmp");

                    connection = (HttpURLConnection) parsedUrl.openConnection();
                    connection.setRequestMethod("GET");
                    connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                    connection.setReadTimeout(READ_TIMEOUT_MS);
                    connection.setInstanceFollowRedirects(true);
                    if (token != null && !token.isEmpty()) {
                        connection.setRequestProperty("Authorization", "Bearer " + token);
                    }

                    int statusCode = connection.getResponseCode();
                    if (statusCode == 409) {
                        throw new IOException("Update metadata is outdated (HTTP 409); please check for updates again");
                    }
                    if (statusCode < 200 || statusCode >= 300) {
                        throw new IOException("APK download failed (HTTP " + statusCode + ")");
                    }

                    long contentLength = connection.getContentLengthLong();
                    if (contentLength > MAX_APK_BYTES) {
                        throw new IOException("APK file exceeds maximum allowed size (" + MAX_APK_BYTES + " bytes)");
                    }
                    if (expectedSize > 0L && contentLength > 0L && contentLength != expectedSize) {
                        throw new IOException(
                            "APK Content-Length (" + contentLength + ") does not match expected size (" + expectedSize + ")"
                        );
                    }

                    long total = contentLength > 0L ? contentLength : (expectedSize > 0L ? expectedSize : -1L);
                    MessageDigest digest = MessageDigest.getInstance("SHA-256");
                    long received = 0L;
                    long lastEmit = 0L;
                    int lastPercent = -1;

                    emitProgress(0L, total, total > 0 ? 0 : -1);

                    try (
                        InputStream input = new BufferedInputStream(connection.getInputStream());
                        FileOutputStream output = new FileOutputStream(tmpFile)
                    ) {
                        byte[] buffer = new byte[8192];
                        int read;
                        while ((read = input.read(buffer)) != -1) {
                            received += read;
                            if (received > MAX_APK_BYTES) {
                                throw new IOException("APK download exceeded maximum allowed size (" + MAX_APK_BYTES + " bytes)");
                            }
                            if (expectedSize > 0L && received > expectedSize) {
                                throw new IOException("APK download exceeded expected size (" + expectedSize + " bytes)");
                            }
                            output.write(buffer, 0, read);
                            digest.update(buffer, 0, read);

                            int percent = total > 0 ? (int) Math.min(100L, (received * 100L) / total) : -1;
                            long now = System.currentTimeMillis();
                            if (now - lastEmit >= PROGRESS_THROTTLE_MS || (percent >= 0 && percent != lastPercent)) {
                                emitProgress(received, total, percent);
                                lastEmit = now;
                                lastPercent = percent;
                            }
                        }
                        output.getFD().sync();
                    }

                    if (received <= 0L) {
                        deleteQuietly(tmpFile);
                        throw new IOException("Downloaded APK is empty");
                    }
                    if (expectedSize > 0L && received != expectedSize) {
                        deleteQuietly(tmpFile);
                        throw new IOException(
                            "Downloaded APK size (" + received + ") does not match expected size (" + expectedSize + ")"
                        );
                    }

                    String actualSha256 = toHex(digest.digest());
                    if (!actualSha256.equals(normalizedSha256)) {
                        deleteQuietly(tmpFile);
                        throw new IOException("APK integrity verification failed (SHA-256 mismatch)");
                    }

                    if (apkFile.exists() && !apkFile.delete()) {
                        deleteQuietly(tmpFile);
                        throw new IOException("Unable to replace previous cached APK");
                    }
                    if (!tmpFile.renameTo(apkFile)) {
                        deleteQuietly(tmpFile);
                        throw new IOException("Unable to finalize downloaded APK");
                    }
                    tmpFile = null;
                    verifiedSize = received;
                }

                try {
                    verifyDownloadedApk(context, apkFile);
                } catch (Exception e) {
                    deleteQuietly(apkFile);
                    throw e;
                }

                emitProgress(verifiedSize, verifiedSize, 100);

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.getPackageManager().canRequestPackageInstalls()) {
                    Intent permissionIntent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + context.getPackageName())
                    );
                    permissionIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    launchActivity(permissionIntent);

                    JSObject result = new JSObject();
                    result.put("status", "permission_required");
                    call.resolve(result);
                    return;
                }

                Uri apkUri = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".fileprovider",
                    apkFile
                );
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                launchActivity(installIntent);

                JSObject result = new JSObject();
                result.put("status", "installing");
                call.resolve(result);
            } catch (Exception e) {
                deleteQuietly(tmpFile);
                call.reject(e.getMessage() != null ? e.getMessage() : "Unable to download or install update", e);
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
                downloading.set(false);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private void emitProgress(long received, long total, int percent) {
        JSObject data = new JSObject();
        data.put("received", received);
        data.put("total", total);
        data.put("percent", percent);
        notifyListeners("downloadProgress", data);
    }

    private void launchActivity(Intent intent) {
        Activity activity = getActivity();
        if (activity != null && !activity.isFinishing()) {
            activity.runOnUiThread(() -> activity.startActivity(intent));
        } else {
            getContext().startActivity(intent);
        }
    }

    private static long parseExpectedSize(PluginCall call) {
        JSObject data = call.getData();
        if (data == null || !data.has("expectedSize") || data.isNull("expectedSize")) {
            return -1L;
        }
        Object raw = data.opt("expectedSize");
        if (!(raw instanceof Number)) {
            throw new IllegalArgumentException("expectedSize must be a positive integer");
        }
        double value = ((Number) raw).doubleValue();
        if (Double.isNaN(value) || Double.isInfinite(value) || value <= 0.0 || Math.floor(value) != value) {
            throw new IllegalArgumentException("expectedSize must be a positive integer");
        }
        long size = (long) value;
        if (size > MAX_APK_BYTES) {
            throw new IllegalArgumentException("APK expectedSize exceeds maximum allowed size (" + MAX_APK_BYTES + " bytes)");
        }
        return size;
    }

    private static void verifyDownloadedApk(Context context, File apkFile)
        throws IOException, PackageManager.NameNotFoundException, NoSuchAlgorithmException {
        PackageManager pm = context.getPackageManager();
        String currentPackageName = context.getPackageName();
        PackageInfo installedInfo = getInstalledPackageInfoWithSigners(pm, currentPackageName);
        PackageInfo archiveInfo = getArchivePackageInfoWithSigners(pm, apkFile.getAbsolutePath());

        if (archiveInfo == null) {
            throw new IOException("Unable to parse downloaded APK package metadata");
        }
        if (archiveInfo.packageName == null || !currentPackageName.equals(archiveInfo.packageName)) {
            throw new IOException(
                "APK package name mismatch (expected " + currentPackageName + ", got " + archiveInfo.packageName + ")"
            );
        }

        long currentVersionCode = getVersionCode(installedInfo);
        long archiveVersionCode = getVersionCode(archiveInfo);
        if (archiveVersionCode <= currentVersionCode) {
            throw new IOException(
                "APK version code (" + archiveVersionCode + ") must be greater than installed version (" + currentVersionCode + ")"
            );
        }

        Set<String> installedFingerprints = extractSigningFingerprints(installedInfo);
        if (installedFingerprints.isEmpty()) {
            throw new IOException("Unable to read installed app signing certificates");
        }
        Set<String> archiveFingerprints = extractSigningFingerprints(archiveInfo);
        if (archiveFingerprints.isEmpty()) {
            throw new IOException("Downloaded APK contains no readable signing certificates");
        }
        if (!installedFingerprints.equals(archiveFingerprints)) {
            throw new IOException("APK signing certificate fingerprint does not match installed app");
        }
    }

    @SuppressWarnings("deprecation")
    private static PackageInfo getInstalledPackageInfoWithSigners(PackageManager pm, String packageName)
        throws PackageManager.NameNotFoundException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.getPackageInfo(
                packageName,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES)
            );
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES);
        }
        return pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES);
    }

    @SuppressWarnings("deprecation")
    private static PackageInfo getArchivePackageInfoWithSigners(PackageManager pm, String archivePath) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.getPackageArchiveInfo(
                archivePath,
                PackageManager.PackageInfoFlags.of(PackageManager.GET_SIGNING_CERTIFICATES)
            );
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return pm.getPackageArchiveInfo(archivePath, PackageManager.GET_SIGNING_CERTIFICATES);
        }
        return pm.getPackageArchiveInfo(archivePath, PackageManager.GET_SIGNATURES);
    }

    @SuppressWarnings("deprecation")
    private static long getVersionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? info.getLongVersionCode()
            : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Signature[] getLegacySignatures(PackageInfo info) {
        return info.signatures;
    }

    private static Set<String> extractSigningFingerprints(PackageInfo info) throws NoSuchAlgorithmException {
        Signature[] signatures = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && info.signingInfo != null) {
            SigningInfo signingInfo = info.signingInfo;
            signatures = signingInfo.getApkContentsSigners();
            if ((signatures == null || signatures.length == 0) && !signingInfo.hasMultipleSigners()) {
                signatures = signingInfo.getSigningCertificateHistory();
            }
        } else {
            signatures = getLegacySignatures(info);
        }

        Set<String> fingerprints = new HashSet<>();
        if (signatures == null) {
            return fingerprints;
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signature : signatures) {
            if (signature == null) continue;
            byte[] certBytes = signature.toByteArray();
            if (certBytes == null || certBytes.length == 0) continue;
            digest.reset();
            fingerprints.add(toHex(digest.digest(certBytes)));
        }
        return fingerprints;
    }

    private static String sanitizeVersion(String version) {
        if (version == null || version.trim().isEmpty()) {
            return "latest";
        }
        return version.trim().replaceAll("[^0-9A-Za-z._-]", "_");
    }

    private static void clearDirectory(File dir) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.isFile()) {
                deleteQuietly(child);
            }
        }
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private static boolean matchesSha256(File file, String expectedSha256) {
        try (InputStream input = new BufferedInputStream(new FileInputStream(file))) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
            return toHex(digest.digest()).equals(expectedSha256);
        } catch (IOException | NoSuchAlgorithmException e) {
            return false;
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }
}
