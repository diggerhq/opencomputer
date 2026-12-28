package dev.opencomputer.app;

import com.google.crypto.tink.subtle.Ed25519Verify;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Which UI bundle the app serves: the Mac app's rules (desktop/src/main/bundle.ts, work 186), for the
 * same published bundle. The built-in copy is the fallback. A fetched one is used only if, whenever it
 * is taken, its manifest's signature verifies against the key in the app, every file matches the
 * manifest's hash, and its version is not lower than the last that worked. It is on trial until its
 * page has said it is up.
 */
final class UiBundle {

    /** Page loads without a word from it before a bundle is given up. */
    static final int MAX_TRIES = 3;

    private static final int PARALLEL = 8;

    private UiBundle() {}

    /** `phone`: the lowest shell number (capacitor.config.ts) the bundle works with. */
    static final class Manifest {

        final long version;
        final int phone;
        final Map<String, String> files;

        Manifest(long version, int phone, Map<String, String> files) {
            this.version = version;
            this.phone = phone;
            this.files = files;
        }
    }

    /** What the app was built with. */
    static final class Shell {

        final File root;
        final long builtinVersion;
        /** An Ed25519 public key in PEM. Empty: the built-in bundle, and nothing is looked for. */
        final String key;
        final int number;

        Shell(File root, long builtinVersion, String key, int number) {
            this.root = root;
            this.builtinVersion = builtinVersion;
            this.key = key;
            this.number = number;
        }
    }

    /** `dir` is null for the built-in bundle. */
    static final class Chosen {

        final File dir;
        final long version;
        final boolean trial;

        Chosen(File dir, long version, boolean trial) {
            this.dir = dir;
            this.version = version;
            this.trial = trial;
        }
    }

    /** Where a bundle's files are: the edge, a directory, the app itself. */
    interface Source {
        byte[] get(String path) throws IOException;
    }

    enum Fetched {
        NONE,
        FETCHED,
        SHELL_TOO_OLD
    }

    /**
     * Kept in state.json. `current` is the fetched bundle that worked, `next` one that has yet to;
     * `tries` counts the times the page of `next` was loaded, `last` is the highest version that
     * worked and `bad` the highest that did not.
     */
    static final class State {

        long last;
        long bad;
        String current;
        String next;
        int tries;

        static State read(File root) {
            State s = new State();
            try {
                JSONObject o = new JSONObject(new String(bytes(new File(root, "state.json")), StandardCharsets.UTF_8));
                s.last = o.optLong("last");
                s.bad = o.optLong("bad");
                s.current = o.isNull("current") ? null : o.getString("current");
                s.next = o.isNull("next") ? null : o.getString("next");
                s.tries = o.optInt("tries");
                return s;
            } catch (IOException | JSONException e) {
                return new State();
            }
        }

        void write(File root) {
            try {
                JSONObject o = new JSONObject();
                o.put("last", last).put("bad", bad).put("tries", tries);
                o.put("current", current == null ? JSONObject.NULL : current);
                o.put("next", next == null ? JSONObject.NULL : next);
                File tmp = new File(root, "state.json.tmp");
                store(tmp, o.toString().getBytes(StandardCharsets.UTF_8));
                move(tmp, new File(root, "state.json"));
            } catch (IOException | JSONException e) {
                throw new IllegalStateException(e);
            }
        }

        /** Remove every bundle this does not name, and what an interrupted fetch left. */
        void sweep(File root) {
            File[] all = root.listFiles(File::isDirectory);
            if (all == null) return;
            for (File d : all) if (!d.getName().equals(current) && !d.getName().equals(next)) remove(d);
        }
    }

    /** `sig` is manifest.sig as the deploy writes it: the signature in base64. */
    static Manifest parse(byte[] bytes, byte[] sig, String key) {
        if (key.isEmpty()) return null;
        try {
            new Ed25519Verify(rawKey(key)).verify(Base64.getMimeDecoder().decode(sig), bytes);
            JSONObject m = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            // A bundle from before the phone took them does not say `phone`, and would never say it is up.
            Object version = m.get("version");
            Object phone = m.get("phone");
            if (!(version instanceof Integer || version instanceof Long) || !(phone instanceof Integer)) return null;
            long v = ((Number) version).longValue();
            if (v < 0) return null;
            JSONObject listed = m.getJSONObject("files");
            Map<String, String> files = new HashMap<>();
            for (Iterator<String> it = listed.keys(); it.hasNext(); ) {
                String path = it.next();
                String hash = listed.getString(path);
                if (!inside(path) || !hash.matches("[0-9a-f]{64}")) return null;
                files.put(path, hash);
            }
            return files.containsKey("index.html") ? new Manifest(v, (Integer) phone, files) : null;
        } catch (GeneralSecurityException | JSONException | IllegalArgumentException e) {
            return null;
        }
    }

    /** The 32 bytes at the end of the key's fixed-length DER. */
    private static byte[] rawKey(String pem) {
        byte[] der = Base64.getMimeDecoder().decode(pem.replaceAll("-----[A-Z ]+-----", ""));
        if (der.length != 44) throw new IllegalArgumentException("not an Ed25519 public key");
        return Arrays.copyOfRange(der, 12, 44);
    }

    private static boolean inside(String path) {
        if (path.indexOf('\\') >= 0 || path.indexOf('\0') >= 0) return false;
        for (String part : path.split("/", -1)) if (part.isEmpty() || part.equals(".") || part.equals("..")) return false;
        return true;
    }

    /** The verified manifest of the bundle in `dir`, or null if anything about it does not hold. */
    static Manifest verify(File dir, String key, long minVersion) {
        try {
            Manifest m = parse(bytes(new File(dir, "manifest.json")), bytes(new File(dir, "manifest.sig")), key);
            if (m == null || m.version < minVersion) return null;
            for (Map.Entry<String, String> e : m.files.entrySet()) {
                if (!sha256(bytes(new File(dir, e.getKey()))).equals(e.getValue())) return null;
            }
            return m;
        } catch (IOException e) {
            return null;
        }
    }

    /** The bundle to serve from now on: the one waiting, else the last that worked, else the built-in. */
    static Chosen choose(Shell shell) {
        State state = State.read(shell.root);
        long floor = Math.max(state.last, shell.builtinVersion);
        if (state.next != null) {
            File dir = new File(shell.root, state.next);
            Manifest m = usable(shell, dir, floor);
            if (m != null && state.tries < MAX_TRIES) return new Chosen(dir, m.version, true);
            if (m != null) {
                condemn(shell.root, m.version);
            } else {
                // Damaged, or older than the app's own by now: not kept, so that it can be fetched again.
                state.next = null;
                state.tries = 0;
                state.write(shell.root);
            }
        }
        if (state.current != null) {
            File dir = new File(shell.root, state.current);
            Manifest m = usable(shell, dir, floor);
            if (m != null) return new Chosen(dir, m.version, false);
        }
        return new Chosen(null, shell.builtinVersion, false);
    }

    private static Manifest usable(Shell shell, File dir, long floor) {
        Manifest m = verify(dir, shell.key, floor);
        return m != null && m.phone <= shell.number ? m : null;
    }

    /** The page of the bundle on trial is being loaded. Counted first, for a person who closes a blank app. */
    static void tried(File root) {
        State s = State.read(root);
        s.tries++;
        s.write(root);
    }

    /** The bundle on trial works: it is the current one, and nothing older may replace it. */
    static void settle(File root, long version) {
        State s = State.read(root);
        s.last = Math.max(s.last, version);
        s.current = s.next;
        s.next = null;
        s.tries = 0;
        s.write(root);
        s.sweep(root);
    }

    /** The bundle on trial does not work: never take it again. */
    static void condemn(File root, long version) {
        State s = State.read(root);
        s.bad = Math.max(s.bad, version);
        s.next = null;
        s.tries = 0;
        s.write(root);
        s.sweep(root);
    }

    /**
     * Fetch a newer bundle into the shell's root as `next`. Files the app already holds in one of
     * `have` are copied. Nothing is named in the state unless the whole of it verified.
     */
    static Fetched fetch(Shell shell, long newerThan, List<Source> have, Source from) throws IOException, InterruptedException {
        byte[] bytes = from.get("manifest.json");
        byte[] sig = from.get("manifest.sig");
        Manifest m = parse(bytes, sig, shell.key);
        if (m == null || m.version <= newerThan) return Fetched.NONE;
        if (m.phone > shell.number) return Fetched.SHELL_TOO_OLD;

        String name = "v" + m.version;
        File tmp = new File(shell.root, name + ".tmp");
        remove(tmp);
        Map<String, Held> held = new HashMap<>();
        for (Source one : have) held(one, held);
        ConcurrentLinkedQueue<Map.Entry<String, String>> left = new ConcurrentLinkedQueue<>(m.files.entrySet());
        ExecutorService pool = Executors.newFixedThreadPool(PARALLEL);
        try {
            List<Future<?>> done = new ArrayList<>();
            for (int i = 0; i < PARALLEL; i++) {
                done.add(
                    pool.submit(() -> {
                        try {
                            for (Map.Entry<String, String> e = left.poll(); e != null; e = left.poll()) {
                                store(new File(tmp, e.getKey()), file(e.getValue(), held, from));
                            }
                        } catch (IOException | RuntimeException e) {
                            left.clear();
                            throw e;
                        }
                        return null;
                    })
                );
            }
            // Told only once every worker has stopped writing.
            IOException failed = null;
            for (Future<?> f : done) {
                try {
                    f.get();
                } catch (ExecutionException e) {
                    failed = new IOException(e.getCause());
                }
            }
            if (failed != null) throw failed;
        } finally {
            pool.shutdownNow();
        }
        store(new File(tmp, "manifest.json"), bytes);
        store(new File(tmp, "manifest.sig"), sig);
        File dir = new File(shell.root, name);
        remove(dir);
        move(tmp, dir);
        State s = State.read(shell.root);
        s.next = name;
        s.tries = 0;
        s.write(shell.root);
        s.sweep(shell.root);
        return Fetched.FETCHED;
    }

    private static byte[] file(String hash, Map<String, Held> held, Source from) throws IOException {
        Held at = held.get(hash);
        if (at != null) {
            try {
                byte[] mine = at.in.get(at.path);
                if (sha256(mine).equals(hash)) return mine;
            } catch (IOException e) {
                // Gone or unreadable: fetched instead.
            }
        }
        byte[] data = from.get("files/" + hash + ".txt");
        if (!sha256(data).equals(hash)) throw new IOException(hash + ": hash mismatch");
        return data;
    }

    private static final class Held {

        final Source in;
        final String path;

        Held(Source in, String path) {
            this.in = in;
            this.path = path;
        }
    }

    /** The files of a bundle by hash, as its manifest has them: a hint, since what is read is hashed again. */
    private static void held(Source in, Map<String, Held> into) {
        try {
            JSONObject files = new JSONObject(new String(in.get("manifest.json"), StandardCharsets.UTF_8)).getJSONObject("files");
            for (Iterator<String> it = files.keys(); it.hasNext(); ) {
                String path = it.next();
                into.put(files.getString(path), new Held(in, path));
            }
        } catch (IOException | JSONException e) {
            // Nothing to copy from.
        }
    }

    static Source in(File dir) {
        return (path) -> bytes(new File(dir, path));
    }

    /** The built-in bundle's version: its manifest's, unverified (the app's own signature covers it), or 0. */
    static long builtinVersion(Source builtin) {
        try {
            return new JSONObject(new String(builtin.get("manifest.json"), StandardCharsets.UTF_8)).optLong("version");
        } catch (IOException | JSONException e) {
            return 0;
        }
    }

    static String sha256(byte[] data) {
        try {
            StringBuilder s = new StringBuilder(64);
            for (byte b : MessageDigest.getInstance("SHA-256").digest(data)) {
                s.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
            }
            return s.toString();
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    static byte[] bytes(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        for (int n = in.read(buf); n >= 0; n = in.read(buf)) out.write(buf, 0, n);
        return out.toByteArray();
    }

    private static byte[] bytes(File file) throws IOException {
        try (InputStream in = new FileInputStream(file)) {
            return bytes(in);
        }
    }

    private static void store(File to, byte[] data) throws IOException {
        Files.createDirectories(to.getParentFile().toPath());
        try (FileOutputStream out = new FileOutputStream(to)) {
            out.write(data);
        }
    }

    private static void move(File from, File to) throws IOException {
        Files.move(from.toPath(), to.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }

    private static void remove(File file) {
        File[] in = file.listFiles();
        if (in != null) for (File f : in) remove(f);
        file.delete();
    }
}
