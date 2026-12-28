package dev.opencomputer.app;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * Keeps the UI current in an installed app (work 195), as the Mac app does (desktop/src/main/ui-updates.ts):
 * looks for a newer bundle, takes it when no one is looking, and goes back if its page never comes up.
 * None of it is the page's, so a broken page still gets its fix. All calls are on the main thread.
 */
final class UiUpdates {

    private static final long MINUTE = 60_000;
    /** After launch, the first look. A phone is often opened for seconds. */
    static final long FIRST = 3_000;
    static final long TICK = 30_000;
    static final long LOOK = 15 * MINUTE;
    /** Between looks, when the app is brought to the front. */
    static final long LOOK_ON_FRONT = 5 * MINUTE;
    /** Out of sight this long, the app is taken as left. A shorter time may be a look at another app. */
    static final long AWAY = 5 * MINUTE;
    /** For a new bundle's page to come up, in front: behind other apps the system may hold it still. */
    static final long TRIAL = 30_000;

    interface Phone {
        /** Milliseconds since some moment, time asleep included. */
        long now();

        /** Run on the main thread, after `ms`. */
        void after(long ms, Runnable run);

        void cancel(Runnable run);

        /** Run away from the main thread. */
        void aside(Runnable run);

        /** Serve this bundle from now on (null: the built-in), and load the page again where it was. */
        void serve(File dir);

        /** The published bundle needs a newer app. */
        void outdated();
    }

    private final UiBundle.Shell shell;
    private final UiBundle.Source edge;
    private final UiBundle.Source builtin;
    private final Phone phone;
    private UiBundle.Chosen chosen;
    private boolean onTrial;
    private boolean awaiting;
    private boolean looking;
    private boolean busy;
    private boolean front = true;
    private boolean outdated;
    private long leftAt;
    private Long lookedAt;
    private final Runnable tick = this::tick;
    private final Runnable late = this::goBack;

    UiUpdates(UiBundle.Shell shell, UiBundle.Source edge, UiBundle.Source builtin, Phone phone) {
        this.shell = shell;
        this.edge = edge;
        this.builtin = builtin;
        this.phone = phone;
        choose();
    }

    /** The bundle to serve: null for the built-in. */
    File dir() {
        return chosen.dir;
    }

    long version() {
        return chosen.version;
    }

    boolean isOutdated() {
        return outdated;
    }

    void start() {
        if (!shell.key.isEmpty()) phone.after(FIRST, tick);
    }

    void stop() {
        phone.cancel(tick);
        endWait();
    }

    /** The page is being loaded. Until it says it is up, a new bundle is on trial. */
    void loaded() {
        busy = false;
        endWait();
        if (!onTrial) return;
        // Opened again and again, as one does with a blank app.
        if (UiBundle.State.read(shell.root).tries >= UiBundle.MAX_TRIES) {
            goBack();
            return;
        }
        UiBundle.tried(shell.root);
        awaiting = true;
        if (front) phone.after(TRIAL, late);
    }

    /** The page is up. */
    void ready() {
        if (!awaiting) return;
        endWait();
        onTrial = false;
        UiBundle.settle(shell.root, chosen.version);
    }

    /** The page holds something a reload would lose. */
    void setBusy(boolean busy) {
        this.busy = busy;
    }

    void toFront() {
        if (front) return;
        front = true;
        if (awaiting) phone.after(TRIAL, late);
        if (!busy && phone.now() - leftAt >= AWAY) take();
        if (lookedAt == null || phone.now() - lookedAt >= LOOK_ON_FRONT) look();
    }

    void toBack() {
        if (!front) return;
        front = false;
        leftAt = phone.now();
        phone.cancel(late);
    }

    private void tick() {
        phone.after(TICK, tick);
        if (lookedAt == null || phone.now() - lookedAt >= LOOK) look();
        if (!busy && !front && phone.now() - leftAt >= AWAY) take();
    }

    /** Fetch a newer bundle, if there is one. One at a time, and never over one on trial. */
    void look() {
        if (shell.key.isEmpty() || onTrial || looking) return;
        looking = true;
        lookedAt = phone.now();
        UiBundle.State state = UiBundle.State.read(shell.root);
        List<UiBundle.Source> have = new ArrayList<>();
        have.add(builtin);
        if (chosen.dir != null) have.add(UiBundle.in(chosen.dir));
        long waiting = 0;
        if (state.next != null) {
            have.add(UiBundle.in(new File(shell.root, state.next)));
            waiting = Long.parseLong(state.next.substring(1));
        }
        long newerThan = Math.max(chosen.version, Math.max(state.bad, waiting));
        phone.aside(() -> {
            UiBundle.Fetched got = UiBundle.Fetched.NONE;
            try {
                got = UiBundle.fetch(shell, newerThan, have, edge);
            } catch (Exception e) {
                // Offline, or a deploy was under way: the next look tries again.
            }
            boolean old = got == UiBundle.Fetched.SHELL_TOO_OLD;
            phone.after(0, () -> {
                looking = false;
                if (!old || outdated) return;
                outdated = true;
                phone.outdated();
            });
        });
    }

    /** Serve the bundle that is waiting, and load the page again, in one step: a page never gets another version's files. */
    private void take() {
        if (onTrial || looking || UiBundle.State.read(shell.root).next == null) return;
        File before = chosen.dir;
        choose();
        if (chosen.dir == null ? before != null : !chosen.dir.equals(before)) phone.serve(chosen.dir);
    }

    private void goBack() {
        endWait();
        UiBundle.condemn(shell.root, chosen.version);
        choose();
        phone.serve(chosen.dir);
    }

    private void choose() {
        chosen = UiBundle.choose(shell);
        onTrial = chosen.trial;
    }

    private void endWait() {
        awaiting = false;
        phone.cancel(late);
    }
}
