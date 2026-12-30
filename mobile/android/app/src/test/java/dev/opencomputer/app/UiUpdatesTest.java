package dev.opencomputer.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.google.crypto.tink.subtle.Ed25519Sign;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/** The Mac app's cases (desktop/test/unit/ui-updates.test.ts), and the phone's own: in front, behind, busy. */
public class UiUpdatesTest {

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    private final Map<String, byte[]> builtin = new HashMap<>();
    private Map<String, byte[]> edge = new HashMap<>();
    private final List<String> asked = new ArrayList<>();
    private Ed25519Sign.KeyPair keys;
    private File root;
    private Clock phone;

    /** A main thread with its own time. */
    private static final class Clock implements UiUpdates.Phone {

        private static final class Due {

            final long at;
            final Runnable run;

            Due(long at, Runnable run) {
                this.at = at;
                this.run = run;
            }
        }

        final List<Due> due = new ArrayList<>();
        final List<String> served = new ArrayList<>();
        long time;
        int outdated;

        @Override
        public long now() {
            return time;
        }

        @Override
        public void after(long ms, Runnable run) {
            due.add(new Due(time + ms, run));
        }

        @Override
        public void cancel(Runnable run) {
            due.removeIf((d) -> d.run == run);
        }

        @Override
        public void aside(Runnable run) {
            run.run();
        }

        @Override
        public void serve(File dir) {
            served.add(dir == null ? "builtin" : dir.getName());
        }

        @Override
        public void outdated() {
            outdated++;
        }

        void pass(long ms) {
            long until = time + ms;
            while (true) {
                Due next = null;
                for (Due d : due) if (d.at <= until && (next == null || d.at < next.at)) next = d;
                if (next == null) break;
                due.remove(next);
                time = next.at;
                next.run.run();
            }
            time = until;
        }
    }

    private static Map<String, String> page(long v) {
        return Map.of("index.html", "<html>" + v, "assets/same.js", "same", "assets/app.js", "app " + v);
    }

    private static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] manifest(long version, Integer phone, Map<String, String> files) throws Exception {
        JSONObject hashes = new JSONObject();
        for (Map.Entry<String, String> f : files.entrySet()) hashes.put(f.getKey(), UiBundle.sha256(utf8(f.getValue())));
        JSONObject m = new JSONObject().put("version", version).put("shell", 1).put("files", hashes);
        if (phone != null) m.put("phone", phone);
        return utf8(m.toString());
    }

    private static Map<String, byte[]> publish(long version, Integer phone, Map<String, String> files, Ed25519Sign.KeyPair by) throws Exception {
        byte[] manifest = manifest(version, phone, files);
        Map<String, byte[]> out = new HashMap<>();
        out.put("manifest.json", manifest);
        out.put("manifest.sig", Base64.getEncoder().encode(new Ed25519Sign(by.getPrivateKey()).sign(manifest)));
        for (String text : files.values()) out.put("files/" + UiBundle.sha256(utf8(text)) + ".txt", utf8(text));
        return out;
    }

    private Map<String, byte[]> publish(long version) throws Exception {
        return publish(version, 1, page(version), keys);
    }

    private static byte[] from(Map<String, byte[]> all, String path) throws IOException {
        byte[] data = all.get(path);
        if (data == null) throw new FileNotFoundException(path);
        return data;
    }

    private String pem() throws IOException {
        ByteArrayOutputStream der = new ByteArrayOutputStream();
        der.write(new byte[] { 0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00 });
        der.write(keys.getPublicKey());
        return "-----BEGIN PUBLIC KEY-----\n" + Base64.getEncoder().encodeToString(der.toByteArray()) + "\n-----END PUBLIC KEY-----\n";
    }

    /** The app is launched: its page is being loaded. */
    private UiUpdates launch(String key, int number) {
        phone = new Clock();
        UiBundle.Source assets = (path) -> from(builtin, path);
        UiUpdates ui = new UiUpdates(
            new UiBundle.Shell(root, UiBundle.builtinVersion(assets), key, number),
            (path) -> {
                synchronized (asked) {
                    asked.add(path);
                }
                return from(edge, path);
            },
            assets,
            phone
        );
        ui.loaded();
        ui.start();
        return ui;
    }

    private UiUpdates launch() throws IOException {
        return launch(pem(), 1);
    }

    /** An app that has taken `v` and had its page come up. */
    private UiUpdates running(long v) throws Exception {
        edge = publish(v);
        look(launch());
        UiUpdates ui = launch();
        ui.ready();
        assertEquals(v, ui.version());
        asked.clear();
        return ui;
    }

    private void look(UiUpdates ui) {
        ui.look();
        phone.pass(0);
    }

    private void leave(UiUpdates ui, long ms) {
        ui.toBack();
        phone.pass(ms);
        ui.toFront();
    }

    private UiBundle.State state() {
        return UiBundle.State.read(root);
    }

    @Before
    public void setUp() throws Exception {
        keys = Ed25519Sign.KeyPair.newKeyPair();
        root = tmp.newFolder("ui");
        for (Map.Entry<String, String> f : page(3).entrySet()) builtin.put(f.getKey(), utf8(f.getValue()));
        builtin.put("manifest.json", manifest(3, 1, page(3)));
    }

    @Test
    public void takesNothingItShouldNot() throws Exception {
        List<Map<String, byte[]>> all = List.of(
            publish(3),
            publish(2),
            publish(5, 1, page(5), Ed25519Sign.KeyPair.newKeyPair()),
            // From before the phone took bundles.
            publish(5, null, page(5), keys),
            publish(5, 1, Map.of("index.html", "x", "../out", "y"), keys)
        );
        for (Map<String, byte[]> one : all) {
            edge = one;
            look(launch());
            assertNull(state().next);
        }
        edge = publish(5);
        look(launch("", 1));
        assertNull(state().next);
    }

    @Test
    public void aDeployUnderWay() throws Exception {
        Map<String, byte[]> whole = publish(5);
        UiUpdates ui = launch();
        edge = new HashMap<>(whole);
        edge.put("manifest.sig", publish(4).get("manifest.sig"));
        look(ui);
        assertNull(state().next);
        edge = new HashMap<>(whole);
        edge.put("files/" + UiBundle.sha256(utf8("app 5")) + ".txt", utf8("<!doctype html>"));
        look(ui);
        assertNull(state().next);
        edge = whole;
        look(ui);
        assertEquals("v5", state().next);
    }

    @Test
    public void fetchesOnlyWhatItLacks() throws Exception {
        edge = publish(5);
        look(launch());
        assertFalse(asked.contains("files/" + UiBundle.sha256(utf8("same")) + ".txt"));
        assertEquals(4, asked.size());
    }

    @Test
    public void looksByItselfAndTakesItWhenLeft() throws Exception {
        edge = publish(5);
        UiUpdates ui = launch();
        phone.pass(UiUpdates.FIRST);
        assertEquals("v5", state().next);
        // Never under the person's eyes, nor after a glance at another app.
        phone.pass(20 * 60_000);
        leave(ui, UiUpdates.AWAY - 1);
        assertTrue(phone.served.isEmpty());
        ui.setBusy(true);
        leave(ui, UiUpdates.AWAY);
        assertTrue(phone.served.isEmpty());
        ui.setBusy(false);
        leave(ui, UiUpdates.AWAY);
        assertEquals(List.of("v5"), phone.served);
        ui.loaded();
        ui.ready();
        assertEquals("v5", state().current);
        assertEquals(5, ui.version());
    }

    @Test
    public void aPageThatNeverComesUpIsDroppedForGood() throws Exception {
        UiUpdates ui = running(5);
        edge = publish(6);
        look(ui);
        leave(ui, UiUpdates.AWAY);
        ui.loaded();
        // Behind other apps the page may be held still: that is not its fault.
        ui.toBack();
        phone.pass(UiUpdates.TRIAL * 2);
        ui.toFront();
        phone.pass(UiUpdates.TRIAL - 1);
        assertEquals(List.of("v6"), phone.served);
        phone.pass(1);
        assertEquals(List.of("v6", "v5"), phone.served);
        assertFalse(new File(root, "v6").exists());
        ui.loaded();
        look(ui);
        assertNull(state().next);
        assertEquals(6, state().bad);
        assertEquals(5, launch().version());

        edge = publish(7);
        ui = launch();
        look(ui);
        assertEquals(7, launch().version());
    }

    @Test
    public void aBlankAppClosedAgainAndAgain() throws Exception {
        edge = publish(5);
        look(launch());
        for (int i = 0; i < UiBundle.MAX_TRIES; i++) assertEquals(5, launch().version());
        assertEquals(3, launch().version());
        assertEquals(5, state().bad);
    }

    @Test
    public void aFileChangedOnDisk() throws Exception {
        running(5);
        Files.write(new File(root, "v5/assets/app.js").toPath(), utf8("something else"));
        UiUpdates ui = launch();
        assertEquals(3, ui.version());
        look(ui);
        assertEquals(5, launch().version());
    }

    @Test
    public void aNewerAppThanItsBundle() throws Exception {
        running(5);
        builtin.put("manifest.json", manifest(8, 1, page(8)));
        assertEquals(8, launch().version());
    }

    @Test
    public void anAppTooOldSaysSoOnce() throws Exception {
        edge = publish(5, 2, page(5), keys);
        UiUpdates ui = launch();
        look(ui);
        look(ui);
        assertTrue(ui.isOutdated());
        assertEquals(1, phone.outdated);
        assertNull(state().next);
    }
}
