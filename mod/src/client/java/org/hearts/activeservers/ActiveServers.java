
package org.hearts.activeservers;

import java.io.IOException;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.loader.api.FabricLoader;
import org.hearts.activeservers.DockConfig;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

public final class ActiveServers
implements ClientModInitializer {
    public static final Logger LOGGER = LoggerFactory.getLogger((String)"ServerDock");
    public static final DockConfig CONFIG = new DockConfig(FabricLoader.getInstance().getConfigDir().resolve("serverdock.properties"));

    public void onInitializeClient() {
        try {
            CONFIG.load();
        }
        catch (IOException | IllegalArgumentException ex) {
            LOGGER.warn("Could not read ServerDock settings; using the default limit", (Throwable)ex);
        }
        LOGGER.info("ServerDock loaded for Minecraft 1.21.11 (background limit: {})", (Object)CONFIG.limit());
    }
}

