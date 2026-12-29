
package org.hearts.activeservers;

import java.util.Iterator;
import java.util.Queue;
import java.util.function.Consumer;
import java.util.function.Predicate;

public final class SelectiveDrain {
    private SelectiveDrain() {
    }

    public static <T> int drain(Queue<T> queue, Predicate<T> eligible, Consumer<T> apply, int limit) {
        int count = 0;
        Iterator iterator = queue.iterator();
        while (iterator.hasNext() && count < limit) {
            Object entry = iterator.next();
            if (!eligible.test(entry)) continue;
            iterator.remove();
            ++count;
            apply.accept(entry);
        }
        return count;
    }
}

