package dev.opencomputer.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** What the page tells the shell, and asks of it (web/src/surface/host-mobile.ts). */
@CapacitorPlugin(name = "UiUpdates")
public class UiUpdatesPlugin extends Plugin {

    private final UiUpdates ui;

    UiUpdatesPlugin(UiUpdates ui) {
        this.ui = ui;
    }

    @PluginMethod
    public void ready(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            ui.ready();
            call.resolve();
        });
    }

    @PluginMethod
    public void busy(PluginCall call) {
        boolean busy = Boolean.TRUE.equals(call.getBoolean("busy", false));
        getActivity().runOnUiThread(() -> {
            ui.setBusy(busy);
            call.resolve();
        });
    }

    @PluginMethod
    public void state(PluginCall call) {
        getActivity().runOnUiThread(() -> call.resolve(new JSObject().put("version", ui.version()).put("outdated", ui.isOutdated())));
    }

    void outdated() {
        notifyListeners("outdated", new JSObject());
    }

    @Override
    protected void handleOnStart() {
        ui.toFront();
    }

    @Override
    protected void handleOnStop() {
        ui.toBack();
    }

    @Override
    protected void handleOnDestroy() {
        ui.stop();
    }
}
