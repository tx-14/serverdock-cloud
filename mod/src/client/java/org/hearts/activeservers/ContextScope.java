
package org.hearts.activeservers;

import java.util.function.Consumer;
import java.util.function.Supplier;

public final class ContextScope {
    private ContextScope() {
    }

    /*
     * WARNING - Removed try catching itself - possible behaviour change.
     */
    public static <T> void run(Supplier<T> capture, Consumer<T> install, T background, Consumer<T> saveBackground, Runnable action) {
        T foreground = capture.get();
        try {
            install.accept(background);
            action.run();
        }
        finally {
            try {
                saveBackground.accept(capture.get());
            }
            finally {
                install.accept(foreground);
            }
        }
    }
}

