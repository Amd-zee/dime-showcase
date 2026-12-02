package app.dime.ledger;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.os.SystemClock;
import android.os.PowerManager;
import android.app.KeyguardManager;
import android.app.ActivityManager;
import android.app.ApplicationStartInfo;
import android.content.Intent;
import android.os.Process;
import android.view.WindowManager;
import android.webkit.WebView;

public class MainActivity extends BridgeActivity {
    long returnedAt = -1;
    private static boolean firstActivity = true;

    @androidx.annotation.RequiresApi(35)
    private long coldLauncherReturn(long visibleAt) {
        // The OS can take longer to create an Activity than the user spent away.
        // A process may also start for a provider or a job. Only use the system's
        // launcher record when its fork belongs to this specific process startup.
        var starts = getSystemService(ActivityManager.class).getHistoricalProcessStartReasons(1);
        if (starts.isEmpty()) return visibleAt;
        ApplicationStartInfo start = starts.get(0);
        if (BuildConfig.DEBUG && android.util.Log.isLoggable("DimeStartup", android.util.Log.DEBUG)) {
            var times = start.getStartupTimestamps();
            android.util.Log.d("DimeStartup", "type=" + start.getStartType() + " reason=" + start.getReason()
                + " launchNs=" + times.get(ApplicationStartInfo.START_TIMESTAMP_LAUNCH)
                + " forkNs=" + times.get(ApplicationStartInfo.START_TIMESTAMP_FORK)
                + " requestMs=" + Process.getStartRequestedUptimeMillis() + " startMs=" + Process.getStartUptimeMillis());
        }
        Intent intent = start.getIntent();
        if (start.getStartType() != ApplicationStartInfo.START_TYPE_COLD
            || (start.getReason() != ApplicationStartInfo.START_REASON_LAUNCHER
                && start.getReason() != ApplicationStartInfo.START_REASON_LAUNCHER_RECENTS)
            || intent == null || !getComponentName().equals(intent.getComponent())) return visibleAt;
        var times = start.getStartupTimestamps();
        Long launch = times.get(ApplicationStartInfo.START_TIMESTAMP_LAUNCH);
        Long fork = times.get(ApplicationStartInfo.START_TIMESTAMP_FORK);
        if (launch == null || fork == null) return visibleAt;
        return AwayPolicy.coldReturn(visibleAt, launch / 1_000_000, fork / 1_000_000,
            Process.getStartRequestedUptimeMillis(), Process.getStartUptimeMillis(),
            Process.getStartRequestedElapsedRealtime());
    }

    private void captureReturn() {
        if (returnedAt < 0 && deviceVisible()) returnedAt = SystemClock.elapsedRealtime();
    }

    boolean deviceVisible() {
        return getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    @Override public void onCreate(Bundle savedInstanceState) {
        captureReturn();
        boolean coldVisible = firstActivity && returnedAt >= 0;
        firstActivity = false;
        getSharedPreferences("CapWebViewSettings", MODE_PRIVATE).edit().remove("serverBasePath").commit();
        registerPlugin(BundledContent.FixedAssets.class);
        registerPlugin(BundledContent.NoHttp.class);
        registerPlugin(BundledContent.NoCookies.class);
        registerPlugin(DimeNativePlugin.class);
        registerPlugin(DimeNavigationPlugin.class);
        super.onCreate(savedInstanceState);
        if (coldVisible && deviceVisible() && android.os.Build.VERSION.SDK_INT >= 35)
            returnedAt = coldLauncherReturn(returnedAt);
        getBridge().setWebViewClient(new BundledContent(getBridge()));
        WebView web = getBridge().getWebView();
        web.removeJavascriptInterface("CapacitorHttpAndroidInterface");
        web.removeJavascriptInterface("CapacitorCookiesAndroidInterface");
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setSaveFormData(false);
        if (android.os.Build.VERSION.SDK_INT >= 26)
            web.setImportantForAutofill(android.view.View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
    }

    @Override public void onRestart() { captureReturn(); super.onRestart(); }
    @Override public void onResume() { captureReturn(); super.onResume(); }
    @Override public void onPause() { returnedAt = -1; super.onPause(); }
}
