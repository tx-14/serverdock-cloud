
package org.hearts.activeservers;

import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.Set;

public final class DeferredReloads<K, V> {
    private final Set<K> parked = Collections.newSetFromMap(new IdentityHashMap());
    private final Map<K, V> pending = new IdentityHashMap();

    public void park(K key) {
        this.parked.add(key);
    }

    public boolean defer(K key, V value) {
        if (!this.parked.contains(key)) {
            return false;
        }
        this.pending.put(key, value);
        return true;
    }

    public V resume(K key) {
        this.parked.remove(key);
        return this.pending.remove(key);
    }

    public boolean parked(K key) {
        return this.parked.contains(key);
    }

    public boolean pending(K key) {
        return this.pending.containsKey(key);
    }

    public Set<K> keys() {
        return Set.copyOf(this.parked);
    }
}

