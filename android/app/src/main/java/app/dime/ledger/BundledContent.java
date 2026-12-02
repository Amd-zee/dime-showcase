package app.dime.ledger;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayInputStream;

/** This app has no remote pages, file picker, native cookies, or general HTTP bridge. */
public final class BundledContent extends BridgeWebViewClient {
    public BundledContent(Bridge bridge) { super(bridge); }

    @CapacitorPlugin(name="WebView") public static class FixedAssets extends Plugin {}
    @CapacitorPlugin(name="CapacitorHttp") public static class NoHttp extends Plugin {}
    @CapacitorPlugin(name="CapacitorCookies") public static class NoCookies extends Plugin {}

    static boolean allowed(Uri uri, boolean document) {
        if (!"https".equals(uri.getScheme()) || !"localhost".equals(uri.getEncodedAuthority())) return false;
        String path = uri.getEncodedPath();
        if ("/".equals(path) || "/index.html".equals(path)) return true;
        return !document && path != null && path.matches("/(assets|brand)/[A-Za-z0-9_-]+[.][A-Za-z0-9]+");
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return !allowed(request.getUrl(), true);
    }
    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (!allowed(request.getUrl(), request.isForMainFrame()))
            return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", null, new ByteArrayInputStream(new byte[0]));
        return super.shouldInterceptRequest(view, request);
    }
}
