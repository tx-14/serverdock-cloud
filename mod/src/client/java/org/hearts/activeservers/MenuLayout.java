
package org.hearts.activeservers;

import java.util.List;

public final class MenuLayout {
    private MenuLayout() {
    }

    public static Placement place(int screenHeight, int multiplayerIndex, List<Box> rows) {
        Box multiplayer = rows.get(multiplayerIndex);
        Box dock = new Box(multiplayer.x, multiplayer.y + multiplayer.height + 4, multiplayer.width, 20);
        boolean occupied = rows.stream().anyMatch(row -> row.intersects(dock));
        List<Box> positioned = rows.stream().map(row -> occupied && row.y >= multiplayer.y + multiplayer.height ? row.move(24) : row).toList();
        int bottom = Math.max(dock.y + dock.height, positioned.stream().mapToInt(row -> row.y + row.height).max().orElse(0));
        int lift = Math.max(0, bottom - (screenHeight - 24));
        return new Placement(positioned.stream().map(row -> row.move(-lift)).toList(), dock.move(-lift));
    }

    public record Box(int x, int y, int width, int height) {
        Box move(int dy) {
            return new Box(this.x, this.y + dy, this.width, this.height);
        }

        boolean intersects(Box other) {
            return this.x < other.x + other.width && this.x + this.width > other.x && this.y < other.y + other.height && this.y + this.height > other.y;
        }
    }

    public record Placement(List<Box> rows, Box dock) {
    }

    public static final class Once {
        private boolean pending;

        public void reset() {
            this.pending = true;
        }

        public void apply(Runnable layout) {
            if (!this.pending) {
                return;
            }
            this.pending = false;
            layout.run();
        }
    }
}

