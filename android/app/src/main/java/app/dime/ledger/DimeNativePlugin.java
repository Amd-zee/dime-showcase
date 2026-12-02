package app.dime.ledger;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.crypto.Cipher;
import org.json.JSONObject;

/** Scoped native API transport: bearer credentials are never returned to the WebView. */
@CapacitorPlugin(name = "DimeNative")
public class DimeNativePlugin extends Plugin {
    private final ExecutorService network = Executors.newSingleThreadExecutor();
    private final ExecutorService revocations = Executors.newSingleThreadExecutor();
    private final List<PluginCall> waitingForResume = new ArrayList<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private SessionVault vault;
    private DeviceIdentity identity;
    private byte[] activeToken;
    private int generation;
    private boolean passwordVerified;
    private AwaySessionStore sessions;
    private boolean cold = true;
    private boolean resumed;
    private boolean away = true;
    private boolean waitForLoginFrame;
    private boolean loginReady;
    private boolean destroyed;
    private View cover;
    private BiometricPrompt prompt;
    private String apiBase;
    private final android.net.ConnectivityManager.NetworkCallback connectivity = new android.net.ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(android.net.Network network) { retryLogouts(); }
    };
    private final Runnable checkDeadline = this::checkDeadline;
    private final BroadcastReceiver screenChanges = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_SCREEN_OFF.equals(intent.getAction())) leave();
            else if (resumed) resumeIfVisible();
        }
    };

    @Override public void load() {
        try {
            vault = new SessionVault(getContext());
            vault.clear();
            identity = new DeviceIdentity(getContext());
            sessions = new AwaySessionStore(getContext());
            apiBase = ApiPolicy.origin(BuildConfig.DIME_API_URL, BuildConfig.DEBUG);
            // One readiness request per process start overlaps Free-plan wake-up
            // with password entry. No credentials, ledger reads, polling or keepalive.
            network.execute(() -> {
                try { send("GET", "/status", null, null, null); }
                catch (Exception ignored) { /* Sign-in performs its own verified request. */ }
            });
            IntentFilter screens = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            screens.addAction(Intent.ACTION_SCREEN_ON);
            screens.addAction(Intent.ACTION_USER_PRESENT);
            getContext().getSystemService(android.net.ConnectivityManager.class).registerDefaultNetworkCallback(connectivity);
            ContextCompat.registerReceiver(getContext(), screenChanges, screens, ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (Exception error) { throw new IllegalStateException("Dime native configuration is invalid", error); }
    }

    private synchronized byte[] tokenCopy() { return activeToken == null ? null : activeToken.clone(); }
    private synchronized boolean hasActiveToken() { return activeToken != null; }
    private synchronized int currentGeneration() { return generation; }
    private synchronized void activate(byte[] token, boolean password) {
        if (activeToken != null) Arrays.fill(activeToken, (byte) 0);
        activeToken = token; passwordVerified = password; generation++;
    }
    private synchronized void lockMemory(boolean notify) {
        if (activeToken != null) Arrays.fill(activeToken, (byte) 0);
        activeToken = null; passwordVerified = false; generation++;
        if (notify) notifyListeners("locked", new JSObject());
    }
    private synchronized void clearCredential() {
        lockMemory(false);
        for (PluginCall pending : waitingForResume) pending.reject("The session changed", "STALE_REQUEST");
        waitingForResume.clear();
        sessions.discard();
        try { vault.clear(); } catch (Exception ignored) { /* Memory is still locked; password fallback remains available. */ }
    }

    /** Retire the credential atomically before attempting any network operation. */
    private synchronized String retire() {
        String id = sessions.queueLogout();
        clearCredential();
        return id;
    }

    private void revoke(String id) throws Exception {
        byte[] token = sessions.forLogout(id);
        if (token == null) return;
        try {
            NativeResponse response = send("POST", "/auth/logout", new JSONObject(), token, null, "DimeLogout ");
            if (response.status != 204 && response.status != 401) throw new IllegalStateException("Sign-out pending");
            sessions.completed(id);
        } finally { Arrays.fill(token, (byte) 0); }
    }

    private synchronized void retryLogouts() {
        if (destroyed) return;
        for (String id : sessions.pending()) {
            revocations.execute(() -> {
                try { revoke(id); } catch (Exception ignored) { /* Retry on the next foreground transition. */ }
            });
        }
    }

    @PluginMethod public void status(PluginCall call) {
        int availability = BiometricManager.from(getContext()).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG);
        call.resolve(new JSObject().put("available", availability == BiometricManager.BIOMETRIC_SUCCESS)
            .put("enabled", identity.enabled()).put("active", hasActiveToken()));
    }

    @PluginMethod public synchronized void signIn(PluginCall call) {
        if (away || destroyed) { call.reject("Return to Dime to sign in", "NOT_FOREGROUND"); return; }
        String username = call.getString("username"); String password = call.getString("password");
        if (username == null || password == null) { call.reject("Enter your username and password", "INVALID_INPUT"); return; }
        int started = currentGeneration();
        network.execute(() -> {
            try {
                JSONObject input = new JSONObject().put("username", username).put("password", password).put("clientType", "android");
                String code = call.getString("code");
                if (code != null && !code.isEmpty()) input.put("code",code);
                NativeResponse response = send("POST", "/auth/login", input, null, null);
                if (response.status == 200) {
                    String credential = response.body.optString("token", "");
                    if (!credential.matches("[A-Za-z0-9_-]{43}")) throw new IllegalStateException("Invalid session");
                    response.body.remove("token");
                    String ticket = response.body.optString("logoutTicket", "");
                    if (!ticket.matches("[a-f0-9-]{36}[.][a-f0-9]{64}")) throw new IllegalStateException("API upgrade required");
                    response.body.remove("logoutTicket");
                    byte[] token = credential.getBytes(StandardCharsets.UTF_8);
                    synchronized (this) {
                        if (started == generation && !away && !destroyed) {
                            retire();
                            sessions.save(token, ticket.getBytes(StandardCharsets.US_ASCII));
                            activate(token, true);
                            token = null;
                        }
                    }
                    if (token != null) {
                        try { sessions.queueRejectedSession(ticket.getBytes(StandardCharsets.US_ASCII)); retryLogouts(); }
                        finally { Arrays.fill(token, (byte) 0); }
                        call.reject("Sign in again", "SESSION_LOCKED"); return;
                    }
                    retryLogouts();
                }
                resolve(call, response);
            } catch (Exception error) { call.reject("We couldn’t reach Dime. Check the test API connection and try again.", "NETWORK_ERROR"); }
        });
    }

    @PluginMethod public synchronized void request(PluginCall call) {
        String path = call.getString("path", ""); String method = call.getString("method", "GET");
        if (!ApiPolicy.allowed(method, path)) { call.reject("Request is outside the Dime API", "INVALID_INPUT"); return; }
        if ("/auth/logout".equals(path)) {
            requireLoginFrame();
            String id = retire();
            network.execute(() -> {
                try { if (id != null) revoke(id); } catch (Exception ignored) { /* Already signed out locally. */ }
                resolve(call, new NativeResponse(204, new JSONObject()));
            });
            return;
        }
        // A WebView can bootstrap behind keyguard, before Android has accepted a visible return.
        if (away) { waitingForResume.add(call); return; }
        byte[] credential = tokenCopy();
        if (credential == null) { call.resolve(new JSObject().put("status", 401).put("data", error("UNAUTHENTICATED", "Sign in to continue"))); return; }
        int started = currentGeneration(); JSONObject body = call.getObject("body"); String key = call.getString("key");
        network.execute(() -> {
            try {
                synchronized (this) {
                    if (started != generation) { call.reject("The session changed", "STALE_REQUEST"); return; }
                    if (away) { waitingForResume.add(call); return; }
                }
                NativeResponse response = send(method, path, body, credential, key);
                synchronized (this) {
                    if (started != generation) { call.reject("The session changed", "STALE_REQUEST"); return; }
                    if (response.status == 401) {
                        requireLoginFrame();
                        clearCredential();
                        notifyListeners("locked", new JSObject(), true);
                    }
                    resolve(call, response);
                }
            } catch (Exception error) {
                call.reject("We couldn’t reach Dime. Check your connection and try again.", "NETWORK_ERROR");
            } finally { Arrays.fill(credential, (byte) 0); }
        });
    }


    @PluginMethod public synchronized void enableBiometric(PluginCall call) {
        if (away || destroyed || !passwordVerified || !hasActiveToken()) { call.reject("Sign in with your password first", "PASSWORD_REQUIRED"); return; }
        if (identity.enabled()) { call.resolve(new JSObject().put("enabled",true)); return; }
        final int started = generation;
        final byte[] credential = tokenCopy();
        try {
            identity.create();
            java.security.Signature signer = identity.signer();
            authenticateSignature(call, signer, "Enable fingerprint sign-in", authenticated -> {
                authenticated.update("Dime enrollment".getBytes(StandardCharsets.UTF_8));
                authenticated.sign();
                network.execute(() -> {
                    try {
                        synchronized (this) {
                            if (generation != started || away || destroyed) throw new IllegalStateException("Session changed");
                        }
                        NativeResponse response = send("POST","/auth/devices",new JSONObject()
                            .put("publicKey",identity.publicKey()).put("label",android.os.Build.MODEL),credential,null);
                        synchronized (this) {
                            if (response.status != 201) throw new IllegalStateException("Enrollment rejected");
                            String id = response.body.getString("deviceId");
                            if (generation != started || away || destroyed) {
                                send("DELETE","/auth/devices/"+id,null,credential,null);
                                throw new IllegalStateException("Session changed");
                            }
                            identity.enrolled(id);
                            call.resolve(new JSObject().put("enabled",true));
                        }
                    } catch (Exception error) { call.reject("Enrollment failed. Use your password and try again.","ENROLLMENT_FAILED"); }
                    finally { Arrays.fill(credential,(byte)0); }
                });
            }, () -> Arrays.fill(credential,(byte)0));
        } catch (Exception error) { Arrays.fill(credential,(byte)0); call.reject("Fingerprint key unavailable. Use password.","BIOMETRIC_INVALIDATED"); }
    }

    @PluginMethod public synchronized void unlock(PluginCall call) {
        if (away || destroyed || !identity.enabled()) { call.reject("Use password to enroll this device","UNAUTHENTICATED"); return; }
        final int started = generation;
        final String deviceId = identity.id();
        network.execute(() -> {
            try {
                NativeResponse challenge = send("POST","/auth/device/challenge",new JSONObject().put("deviceId",deviceId),null,null);
                if (challenge.status != 200) {
                    synchronized (this) {
                        if (challenge.status == 401 && started == generation && identity.id().equals(deviceId)) identity.clear();
                    }
                    call.reject("Device sign-in unavailable. Use password.","DEVICE_REJECTED"); return;
                }
                synchronized (this) {
                    if (started != generation || away || destroyed) { call.reject("Session changed","SESSION_LOCKED"); return; }
                    java.security.Signature signer;
                    try { signer = identity.signer(); }
                    catch (Exception error) { identity.clear(); call.reject("Fingerprint enrollment changed. Use password.","BIOMETRIC_INVALIDATED"); return; }
                    authenticateSignature(call,signer,"Sign in with fingerprint",authenticated -> {
                        authenticated.update(challenge.body.getString("message").getBytes(StandardCharsets.UTF_8));
                        String proof = android.util.Base64.encodeToString(authenticated.sign(),android.util.Base64.NO_WRAP);
                        network.execute(() -> {
                            try {
                                NativeResponse response = send("POST","/auth/device/verify",new JSONObject().put("deviceId",deviceId)
                                    .put("challengeId",challenge.body.getString("id")).put("signature",proof),null,null);
                                if (response.status != 200) { call.reject("Fingerprint sign-in expired or device access was removed. Use password.","DEVICE_REJECTED"); return; }
                                String tokenText=response.body.getString("token"), ticket=response.body.getString("logoutTicket");
                                response.body.remove("token"); response.body.remove("logoutTicket");
                                byte[] token=tokenText.getBytes(StandardCharsets.US_ASCII);
                                synchronized (this) {
                                    if (started != generation || away || destroyed || !identity.id().equals(deviceId)) {
                                        try { sessions.queueRejectedSession(ticket.getBytes(StandardCharsets.US_ASCII)); retryLogouts(); }
                                        finally { Arrays.fill(token,(byte)0); }
                                        call.reject("Session changed","SESSION_LOCKED"); return;
                                    }
                                    retire();
                                    sessions.save(token,ticket.getBytes(StandardCharsets.US_ASCII),false);
                                    activate(token,false);
                                    resolve(call,response);
                                    retryLogouts();
                                }
                            } catch (Exception error) { call.reject("Could not verify sign-in. Check your connection or use password.","NETWORK_ERROR"); }
                        });
                    }, () -> {});
                }
            } catch (Exception error) { call.reject("Could not reach Dime. Check your connection or use password.","NETWORK_ERROR"); }
        });
    }

    @PluginMethod public synchronized void disableBiometric(PluginCall call) {
        final String id=identity.id();
        final byte[] credential=tokenCopy();
        generation++;
        try { identity.clear(); }
        catch (Exception error) { call.reject("Could not remove device key","STORAGE_ERROR"); return; }
        network.execute(() -> {
            try { if (credential != null && !id.isEmpty()) send("DELETE","/auth/devices/"+id,null,credential,null); }
            catch (Exception ignored) { /* The deleted private key cannot sign another challenge. */ }
            finally { if (credential != null) Arrays.fill(credential,(byte)0); }
            call.resolve(new JSObject().put("enabled",false));
        });
    }

    private interface SignedAction { void run(java.security.Signature signature) throws Exception; }
    private void authenticateSignature(PluginCall call, java.security.Signature signer, String title, SignedAction action, Runnable cancel) {
        main.post(() -> {
            if (destroyed || away || prompt != null) { cancel.run(); call.reject("Return to Dime and retry","BIOMETRIC_BUSY"); return; }
            prompt=new BiometricPrompt(getActivity(),ContextCompat.getMainExecutor(getContext()),new BiometricPrompt.AuthenticationCallback() {
                @Override public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                    prompt=null;
                    try {
                        if (result.getCryptoObject()==null || result.getCryptoObject().getSignature()==null) throw new IllegalStateException("Signature required");
                        action.run(result.getCryptoObject().getSignature());
                    } catch (Exception error) { cancel.run(); call.reject("Fingerprint access changed. Use password.","BIOMETRIC_INVALIDATED"); }
                }
                @Override public void onAuthenticationError(int code,@NonNull CharSequence text) {
                    prompt=null; cancel.run(); call.reject("Fingerprint sign-in cancelled. Use password.","BIOMETRIC_CANCELLED");
                }
            });
            prompt.authenticate(new BiometricPrompt.PromptInfo.Builder().setTitle(title)
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG).setNegativeButtonText("Use password").build(),
                new BiometricPrompt.CryptoObject(signer));
        });
    }

    @PluginMethod public synchronized void lock(PluginCall call) {
        requireLoginFrame();
        sessions.manualLock();
        lockMemory(true);
        call.resolve();
    }

    /** This opaque native view stays in front of the WebView until the resume decision is complete. */
    private void coverLedger() {
        if (cover != null) return;
        ViewGroup root = getActivity().findViewById(android.R.id.content);
        cover = new View(getContext());
        cover.setBackgroundColor(0xff0a1816);
        cover.setClickable(true);
        cover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        root.addView(cover, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
        bridge.getWebView().setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    }
    private void uncoverLedger() {
        if (cover == null) return;
        ((ViewGroup) cover.getParent()).removeView(cover);
        cover = null;
        bridge.getWebView().setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
    }
    private synchronized void requireLoginFrame() {
        waitForLoginFrame = true;
        loginReady = false;
        if (Looper.myLooper() == Looper.getMainLooper()) coverLedger();
        else main.post(() -> { if (!destroyed && waitForLoginFrame) coverLedger(); });
    }
    private synchronized void expire() {
        requireLoginFrame();
        retire();
        notifyListeners("locked", new JSObject(), true);
        retryLogouts();
    }
    private synchronized void checkDeadline() {
        if (!away || !sessions.exists() || destroyed) return;
        long now = SystemClock.elapsedRealtime();
        MainActivity activity = (MainActivity) getActivity();
        // A return callback may already have started before slow WebView startup or onResume.
        if (activity.returnedAt >= 0 && activity.returnedAt >= sessions.awayElapsed() && activity.deviceVisible()) return;
        if (!sessions.canResume(now)) expire();
        else main.postDelayed(checkDeadline, AwayPolicy.LIMIT_MS - (now - sessions.awayElapsed()));
    }
    private synchronized void leave() {
        if (destroyed) return;
        ((MainActivity) getActivity()).returnedAt = -1;
        coverLedger();
        away = true;
        sessions.markAway(cold);
        main.removeCallbacks(checkDeadline);
        if (sessions.exists()) checkDeadline();
    }
    private synchronized void resumeIfVisible() {
        if (!away || destroyed) return;
        MainActivity activity = (MainActivity) getActivity();
        if (!activity.deviceVisible()) { coverLedger(); activity.returnedAt = -1; return; }
        long returned = activity.returnedAt >= 0 ? activity.returnedAt : SystemClock.elapsedRealtime();
        main.removeCallbacks(checkDeadline);
        away = false;
        if (sessions.exists()) {
            if (!sessions.canResume(returned)) expire();
            else {
                try {
                    if (cold && !sessions.manuallyLocked()) {
                        byte[] token = sessions.restore(returned);
                        if (token == null) throw new IllegalStateException("Missing session");
                        activate(token, sessions.passwordVerified());
                    }
                    sessions.markForeground();
                } catch (Exception error) { expire(); }
            }
        } else if (cold && vault.enabled()) {
            // A biometric credential from an older install has no trusted away timestamp.
            expire();
        }
        cold = false;
        for (PluginCall call : waitingForResume) request(call);
        waitingForResume.clear();
        if (!waitForLoginFrame) uncoverLedger();
        else if (loginReady) revealLogin();
        retryLogouts();
    }

    @PluginMethod public void signedOutScreenReady(PluginCall call) {
        main.post(() -> {
            if (!destroyed && waitForLoginFrame && !hasActiveToken()) {
                loginReady = true;
                if (!away) revealLogin();
            }
            call.resolve();
        });
    }
    private void revealLogin() {
        int expected = currentGeneration();
        bridge.getWebView().postVisualStateCallback(expected, new WebView.VisualStateCallback() {
            @Override public void onComplete(long requestId) {
                if (!destroyed && !away && loginReady && waitForLoginFrame && expected == currentGeneration()) {
                    waitForLoginFrame = false;
                    uncoverLedger();
                }
            }
        });
    }
    @Override protected void handleOnPause() { resumed = false; leave(); }
    @Override protected void handleOnResume() { resumed = true; resumeIfVisible(); }
    @Override protected void handleOnStop() {
        if (away) leave();
        if (prompt != null) prompt.cancelAuthentication();
    }
    @Override protected synchronized void handleOnDestroy() {
        destroyed = true;
        main.removeCallbacks(checkDeadline);
        getContext().getSystemService(android.net.ConnectivityManager.class).unregisterNetworkCallback(connectivity);
        getContext().unregisterReceiver(screenChanges);
        lockMemory(false);
        network.shutdown();
        revocations.shutdown();
    }

    private static JSObject error(String code, String message) { return new JSObject().put("error", new JSObject().put("code", code).put("message", message)); }
    private static final class NativeResponse { int status; JSONObject body; NativeResponse(int code, JSONObject value) { status = code; body = value; } }
    private void resolve(PluginCall call, NativeResponse response) { call.resolve(new JSObject().put("status", response.status).put("data", response.body)); }
    private NativeResponse send(String method, String path, JSONObject body, byte[] credential, String key) throws Exception {
        return send(method, path, body, credential, key, "Bearer ");
    }
    private NativeResponse send(String method, String path, JSONObject body, byte[] credential, String key, String scheme) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) URI.create(apiBase + "/api/v1" + path).toURL().openConnection();
        try {
            connection.setRequestMethod(method); connection.setConnectTimeout(10000); connection.setReadTimeout(15000);
            connection.setInstanceFollowRedirects(false); connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            if (credential != null) connection.setRequestProperty("Authorization", scheme + new String(credential, StandardCharsets.UTF_8));
            if (key != null) connection.setRequestProperty("Idempotency-Key", key);
            if (body != null) {
                connection.setDoOutput(true); connection.setRequestProperty("Content-Type", "application/json");
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                try (java.io.OutputStream output = connection.getOutputStream()) { output.write(bytes); }
            }
            int code = connection.getResponseCode();
            if (code >= 300 && code < 400) throw new IllegalStateException("API redirects are not allowed");
            InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (code == 204) return new NativeResponse(code, new JSONObject());
            if (stream == null) throw new IllegalStateException("Invalid API response");
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            try (InputStream input = stream) {
                byte[] buffer = new byte[8192]; int count;
                while ((count = input.read(buffer)) != -1) { if (bytes.size() + count > 8 * 1024 * 1024) throw new IllegalStateException("Response too large"); bytes.write(buffer, 0, count); }
            }
            JSONObject value = new JSONObject(bytes.toString(StandardCharsets.UTF_8.name()));
            return new NativeResponse(code, value);
        } finally { connection.disconnect(); }
    }
}
