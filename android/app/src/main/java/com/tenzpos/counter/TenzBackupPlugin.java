package com.tenzpos.counter;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.widget.Toast;

import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Collections;
import java.util.Locale;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * What the backup needs from Android and nothing else:
 * - Google authorisation for the drive.file scope (Google does not allow sign-in inside a WebView),
 * - one secret kept under a key in the Android Keystore,
 * - saving, sharing and tidying backup files, and saving or sharing the app's exports.
 * No npm package offers these three together, and each is a few calls to the platform, so they live here.
 */
@CapacitorPlugin(name = "TenzBackup")
public class TenzBackupPlugin extends Plugin {
    private static final String DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
    private static final String PREFS = "tenz_backup";
    private static final String KEY_ALIAS = "tenzpos.backup";
    private static final String FOLDER = Environment.DIRECTORY_DOWNLOADS + "/TenzPOS";

    private ActivityResultLauncher<IntentSenderRequest> consent;
    private PluginCall waiting;

    private static final String CHOSEN = "com.tenzpos.counter.SHARE_CHOSEN";
    /** Set when a target was picked in the share sheet. Closing the sheet leaves it false. */
    private volatile boolean chosen;
    private final BroadcastReceiver picked = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            chosen = true;
        }
    };

    @Override
    public void load() {
        ContextCompat.registerReceiver(getContext(), picked, new IntentFilter(CHOSEN), ContextCompat.RECEIVER_NOT_EXPORTED);
        clearOutgoing();
        consent = getBridge().registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), result -> {
            PluginCall call = waiting;
            waiting = null;
            if (call == null) return;
            if (result.getResultCode() != Activity.RESULT_OK) {
                call.reject("The Google sign-in was closed", "CANCELLED");
                return;
            }
            try {
                answer(call, Identity.getAuthorizationClient(getActivity()).getAuthorizationResultFromIntent(result.getData()));
            } catch (ApiException e) {
                fail(call, e);
            }
        });
    }

    @PluginMethod
    public void info(PluginCall call) {
        JSObject out = new JSObject();
        // Saving into Downloads without asking needs Android 10.
        out.put("canSave", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q);
        call.resolve(out);
    }

    // --- Google ------------------------------------------------------------------------------------------------------

    @PluginMethod
    public void driveAuthorize(PluginCall call) {
        boolean interactive = Boolean.TRUE.equals(call.getBoolean("interactive", false));
        AuthorizationRequest request = AuthorizationRequest.builder()
            .setRequestedScopes(Collections.singletonList(new Scope(DRIVE_FILE)))
            .build();
        Identity.getAuthorizationClient(getActivity())
            .authorize(request)
            .addOnSuccessListener(result -> {
                if (!result.hasResolution()) {
                    answer(call, result);
                } else if (!interactive || waiting != null) {
                    call.reject("Google needs the owner to connect", "NEEDS_SIGN_IN");
                } else {
                    waiting = call;
                    consent.launch(new IntentSenderRequest.Builder(result.getPendingIntent().getIntentSender()).build());
                }
            })
            .addOnFailureListener(e -> fail(call, e));
    }

    @PluginMethod
    public void driveClearToken(PluginCall call) {
        String token = call.getString("token");
        if (token == null) {
            call.resolve();
            return;
        }
        Identity.getAuthorizationClient(getActivity())
            .clearToken(ClearTokenRequest.builder().setToken(token).build())
            .addOnCompleteListener(task -> call.resolve());
    }

    private void answer(PluginCall call, AuthorizationResult result) {
        if (result.getAccessToken() == null) {
            call.reject("Google did not give access", "NEEDS_SIGN_IN");
            return;
        }
        JSObject out = new JSObject();
        out.put("accessToken", result.getAccessToken());
        call.resolve(out);
    }

    private void fail(PluginCall call, Exception e) {
        boolean offline = e instanceof ApiException && ((ApiException) e).getStatusCode() == CommonStatusCodes.NETWORK_ERROR;
        call.reject(e.getMessage(), offline ? "OFFLINE" : "NEEDS_SIGN_IN", e);
    }

    // --- The one secret ----------------------------------------------------------------------------------------------

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SecretKey keystoreKey() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY_ALIAS)) return (SecretKey) store.getKey(KEY_ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void secureSet(PluginCall call) {
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, keystoreKey());
            byte[] sealed = cipher.doFinal(call.getString("value", "").getBytes(StandardCharsets.UTF_8));
            prefs().edit()
                .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString("data", Base64.encodeToString(sealed, Base64.NO_WRAP))
                .apply();
            call.resolve();
        } catch (Exception e) {
            call.reject("The tablet could not keep the backup key", e);
        }
    }

    @PluginMethod
    public void secureGet(PluginCall call) {
        JSObject out = new JSObject();
        String iv = prefs().getString("iv", null);
        String data = prefs().getString("data", null);
        if (iv != null && data != null) {
            try {
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), new GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)));
                out.put("value", new String(cipher.doFinal(Base64.decode(data, Base64.NO_WRAP)), StandardCharsets.UTF_8));
            } catch (Exception e) {
                // The Keystore key is gone: the app asks for the password again.
                prefs().edit().clear().apply();
            }
        }
        call.resolve(out);
    }

    @PluginMethod
    public void secureRemove(PluginCall call) {
        prefs().edit().clear().apply();
        call.resolve();
    }

    // --- Files -------------------------------------------------------------------------------------------------------

    private File outgoing(String id) throws IOException {
        if (id == null || !id.matches("[A-Za-z0-9-]{1,64}")) throw new IOException("bad id");
        File dir = new File(getContext().getCacheDir(), "backup-out");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no room");
        return new File(dir, id);
    }

    /** The kinds of file the app makes, by their ending, and nothing with a path in its name. */
    private static String typeOf(String name) throws IOException {
        if (name == null || name.startsWith(".") || name.contains("/") || name.contains("\\")
                || name.getBytes(StandardCharsets.UTF_8).length > 240) {
            throw new IOException("bad name");
        }
        String ending = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        switch (ending) {
            case "tenzpos": return "application/octet-stream";
            case "html": return "text/html";
            case "csv": return "text/csv";
            case "json": return "application/json";
            case "pdf": return "application/pdf";
            case "zip": return "application/zip";
            case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            case "jpg": return "image/jpeg";
            case "png": return "image/png";
            default: throw new IOException("bad name");
        }
    }

    /** The web app hands a file over in pieces (base64), then asks for it to be saved or shared. */
    @PluginMethod
    public void writeChunk(PluginCall call) {
        try {
            File file = outgoing(call.getString("id"));
            if (Boolean.TRUE.equals(call.getBoolean("first", false))) clearOutgoing();
            try (OutputStream out = new FileOutputStream(file, true)) {
                out.write(Base64.decode(call.getString("data", ""), Base64.DEFAULT));
            }
            call.resolve();
        } catch (Exception e) {
            discard(call.getString("id"));
            call.reject("The tablet could not write the file", e);
        }
    }

    /** Leftovers of an hour ago or more. A younger one may still be in use: another transfer, or an app reading a shared copy. */
    private void clearOutgoing() {
        File[] old = new File(getContext().getCacheDir(), "backup-out").listFiles();
        if (old == null) return;
        long before = System.currentTimeMillis() - 60 * 60 * 1000;
        for (File f : old) {
            if (f.lastModified() > before) continue;
            File[] inside = f.listFiles();
            if (inside != null) for (File x : inside) x.delete();
            f.delete();
        }
    }

    @PluginMethod
    public void saveToDownloads(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("This tablet cannot save by itself", "USE_SHARE");
            return;
        }
        ContentResolver resolver = getContext().getContentResolver();
        Uri uri = null;
        try {
            File from = outgoing(call.getString("id"));
            ContentValues values = new ContentValues();
            String name = call.getString("name");
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, typeOf(name));
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, FOLDER);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("no place to save");
            try (InputStream in = new FileInputStream(from); OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IOException("no place to save");
                byte[] buffer = new byte[65536];
                for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            from.delete();
            // A backup says so on its own screen; anything else would otherwise be saved without a word.
            if (!name.endsWith(".tenzpos")) {
                getActivity().runOnUiThread(() ->
                    Toast.makeText(getContext(), "Saved in Downloads/TenzPOS: " + name, Toast.LENGTH_LONG).show());
            }
            call.resolve();
        } catch (Exception e) {
            if (uri != null) resolver.delete(uri, null, null);
            discard(call.getString("id"));
            call.reject("The tablet could not save the file", e);
        }
    }

    @PluginMethod
    public void shareFile(PluginCall call) {
        try {
            File from = outgoing(call.getString("id"));
            File dir = new File(from.getParentFile(), from.getName() + "-share");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no room");
            String type = typeOf(call.getString("name"));
            File named = new File(dir, call.getString("name"));
            if (!from.renameTo(named)) throw new IOException("no room");
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", named);
            Intent send = new Intent(Intent.ACTION_SEND)
                .setType(type)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            chosen = false;
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent told = PendingIntent.getBroadcast(getContext(), 0,
                    new Intent(CHOSEN).setPackage(getContext().getPackageName()), flags);
            String title = type.equals("application/octet-stream") ? "Send your backup" : "Send your file";
            startActivityForResult(call, Intent.createChooser(send, title, told.getIntentSender()), "shared");
        } catch (Exception e) {
            discard(call.getString("id"));
            call.reject("The tablet could not share the file", e);
        }
    }

    /** The share sheet has closed. A target that was picked has been reported by now, or is about to be. */
    @ActivityCallback
    private void shared(PluginCall call, ActivityResult result) {
        if (call == null) return;
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            JSObject out = new JSObject();
            out.put("shared", chosen);
            call.resolve(out);
        }, 500);
    }

    /** A transfer that failed leaves nothing behind. */
    private void discard(String id) {
        try {
            File file = outgoing(id);
            File dir = new File(file.getParentFile(), file.getName() + "-share");
            File[] inside = dir.listFiles();
            if (inside != null) for (File x : inside) x.delete();
            dir.delete();
            file.delete();
        } catch (IOException ignored) {
            // A bad id: there is nothing to remove.
        }
    }

    /** This app's own backups in Downloads. */
    private static final String SAVED =
            MediaStore.MediaColumns.RELATIVE_PATH + " = ? AND " + MediaStore.MediaColumns.DISPLAY_NAME + " LIKE ?";

    private static String[] savedArgs() {
        return new String[] { FOLDER + "/", "TenzPOS-%.tenzpos" };
    }

    /** Only the files this app saved itself are visible to it, so nothing else can be listed or removed. */
    @PluginMethod
    public void listSaved(PluginCall call) {
        JSArray files = new JSArray();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            String[] columns = {
                MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME,
                MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.DATE_ADDED
            };
            try (Cursor c = getContext().getContentResolver().query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, columns,
                    SAVED, savedArgs(), null)) {
                while (c != null && c.moveToNext()) {
                    JSObject f = new JSObject();
                    f.put("id", String.valueOf(c.getLong(0)));
                    f.put("name", c.getString(1));
                    f.put("size", c.getLong(2));
                    f.put("createdAt", c.getLong(3) * 1000);
                    files.put(f);
                }
            }
        }
        JSObject out = new JSObject();
        out.put("files", files);
        call.resolve(out);
    }

    @PluginMethod
    public void deleteSaved(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            try {
                long id = Long.parseLong(call.getString("id", ""));
                Uri file = ContentUris.withAppendedId(MediaStore.Downloads.EXTERNAL_CONTENT_URI, id);
                // Only a backup of this app's own, as listSaved would list it: never another download.
                try (Cursor c = getContext().getContentResolver().query(file, new String[] { MediaStore.MediaColumns._ID },
                        SAVED, savedArgs(), null)) {
                    if (c == null || !c.moveToFirst()) throw new IOException("not a TenzPOS backup");
                }
                getContext().getContentResolver().delete(file, null, null);
            } catch (Exception e) {
                call.reject("The old backup file could not be removed", e);
                return;
            }
        }
        call.resolve();
    }
}
