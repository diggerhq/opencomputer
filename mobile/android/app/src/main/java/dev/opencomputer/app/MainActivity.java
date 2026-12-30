package dev.opencomputer.app;

import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.PluginConfig;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends BridgeActivity implements UiUpdates.Phone {

    /** The built-in bundle, in the app's assets. */
    private static final String BUILTIN = "public";

    private final Handler main = new Handler(Looper.getMainLooper());
    private UiUpdatesPlugin plugin;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Before the bridge, which loads the page: which bundle that is of.
        config = CapConfig.loadDefault(this);
        PluginConfig c = config.getPluginConfiguration("UiUpdates");
        String base = c.getString("base", "");
        UiBundle.Source builtin = (path) -> {
            try (InputStream in = getAssets().open(BUILTIN + "/" + path)) {
                return UiBundle.bytes(in);
            }
        };
        File root = new File(getNoBackupFilesDir(), "ui");
        root.mkdirs();
        UiBundle.Shell shell = new UiBundle.Shell(root, UiBundle.builtinVersion(builtin), c.getString("key", ""), c.getInt("shell", 0));
        UiUpdates ui = new UiUpdates(shell, (path) -> get(base + "/" + path), builtin, this);
        plugin = new UiUpdatesPlugin(ui);
        bridgeBuilder.addPluginInstance(plugin);
        bridgeBuilder.addWebViewListener(
            new WebViewListener() {
                @Override
                public void onPageStarted(WebView webView) {
                    ui.loaded();
                }
            }
        );
        // Always said, so that the bridge does not take a directory a page once named to its own WebView plugin.
        bridgeBuilder.setServerPath(
            ui.dir() == null
                ? new ServerPath(ServerPath.PathType.ASSET_PATH, BUILTIN)
                : new ServerPath(ServerPath.PathType.BASE_PATH, ui.dir().getPath())
        );
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        ui.start();
    }

    /** A 200's body; anything else throws, a redirect too. */
    private static byte[] get(String url) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        c.setRequestProperty("Cache-Control", "no-cache");
        c.setConnectTimeout(15_000);
        c.setReadTimeout(60_000);
        if (c.getResponseCode() != 200) throw new IOException(url + ": " + c.getResponseCode());
        try (InputStream in = c.getInputStream()) {
            return UiBundle.bytes(in);
        }
    }

    @Override
    public long now() {
        return SystemClock.elapsedRealtime();
    }

    @Override
    public void after(long ms, Runnable run) {
        main.postDelayed(run, ms);
    }

    @Override
    public void cancel(Runnable run) {
        main.removeCallbacks(run);
    }

    @Override
    public void aside(Runnable run) {
        new Thread(run, "ui-updates").start();
    }

    @Override
    public void serve(File dir) {
        if (dir == null) bridge.getLocalServer().hostAssets(BUILTIN);
        else bridge.getLocalServer().hostFiles(dir.getPath());
        bridge.getWebView().reload();
    }

    @Override
    public void outdated() {
        plugin.outdated();
    }
}
