package app.dime.ledger;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.regex.Pattern;

/** Saves only screen identifiers. The WebView reopens the screen after verifying the session. */
@CapacitorPlugin(name = "DimeNavigation")
public class DimeNavigationPlugin extends Plugin {
    private static final Pattern UUID = Pattern.compile("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}");
    private static final Pattern MONTH = Pattern.compile("[0-9]{4}-(0[1-9]|1[0-2])");
    private SharedPreferences screen;
    private final OnBackPressedCallback home = new OnBackPressedCallback(false) {
        @Override public void handleOnBackPressed() { getBridge().triggerWindowJSEvent("dime:home"); }
    };

    @Override public void load() {
        screen = getContext().getSharedPreferences("dime_navigation", Context.MODE_PRIVATE);
        getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), home);
    }

    @PluginMethod public void restore(PluginCall call) {
        String session = call.getString("sessionId", "");
        JSObject route = new JSObject();
        if (UUID.matcher(session).matches() && session.equals(screen.getString("session", null))) {
            route.put("view", screen.getString("view", "overview"));
            route.put("month", screen.getString("month", ""));
            route.put("dialog", screen.getString("dialog", ""));
        }
        call.resolve(route);
    }

    @PluginMethod public void save(PluginCall call) {
        String session = call.getString("sessionId", "");
        String view = call.getString("view", "");
        String month = call.getString("month", "");
        String dialog = call.getString("dialog", "");
        if (!UUID.matcher(session).matches()
                || !("overview".equals(view) || "statements".equals(view) || "account".equals(view))
                || !(month.isEmpty() || MONTH.matcher(month).matches())
                || !(dialog.isEmpty() || "report".equals(dialog) || UUID.matcher(dialog).matches())) {
            call.reject("Invalid Dime screen");
            return;
        }
        getActivity().runOnUiThread(() -> home.setEnabled(!"overview".equals(view) || !dialog.isEmpty()));
        // Commit on Capacitor's plugin thread so the screen survives immediate background process death.
        boolean saved = screen.edit().putString("session", session).putString("view", view)
                .putString("month", month).putString("dialog", dialog).commit();
        if (saved) call.resolve(); else call.reject("Could not save your current screen");
    }

    @PluginMethod public void clear(PluginCall call) {
        getActivity().runOnUiThread(() -> home.setEnabled(false));
        if (screen.edit().clear().commit()) call.resolve(); else call.reject("Could not clear the saved screen");
    }
}
