
package org.hearts.activeservers;

import java.nio.file.Path;
import java.util.Collections;
import java.util.Set;
import java.util.UUID;
import java.util.WeakHashMap;
import java.util.function.Consumer;
import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.client.MinecraftClient;
import net.minecraft.resource.ResourcePackProfile;
import net.minecraft.client.RunArgs;
import net.minecraft.client.resource.server.ReloadScheduler;
import net.minecraft.client.resource.server.ServerResourcePackManager;
import org.hearts.activeservers.ActiveServers;
import org.hearts.activeservers.DeferredReloads;
import org.hearts.activeservers.mixin.ClientAccess;
import org.hearts.activeservers.mixin.PackEntryAccess;
import org.hearts.activeservers.mixin.PackLoaderAccess;
import org.hearts.activeservers.mixin.PackManagerAccess;

public final class ResourcePacks {
    private static Path cacheRoot;
    private static RunArgs.Network network;
    private static final DeferredReloads<ServerResourcePackLoader, ReloadScheduler.ReloadContext> RELOADS;
    private static final Set<ServerResourcePackLoader> CLOSED;

    private ResourcePacks() {
    }

    public static void configure(Path directory, RunArgs.Network args) {
        if (cacheRoot == null) {
            cacheRoot = directory.resolve("serverdock");
            network = args;
        }
    }

    public static ServerResourcePackLoader visible() {
        return ((ClientAccess)MinecraftClient.getInstance()).activeServers$packLoader();
    }

    public static void registerVisible(Consumer<ResourcePackProfile> consumer) {
        ((PackLoaderAccess)ResourcePacks.visible()).activeServers$provider().register(consumer);
    }

    public static boolean readyToSwitch() {
        MinecraftClient client = MinecraftClient.getInstance();
        ServerResourcePackLoader loader = ResourcePacks.visible();
        if (client.getOverlay() != null) {
            return false;
        }
        PackLoaderAccess access = (PackLoaderAccess)loader;
        ServerResourcePackManager manager = access.activeServers$manager();
        manager.update();
        if (client.getOverlay() != null || access.activeServers$reloadContext() != null) {
            return false;
        }
        for (Object entry : ((PackManagerAccess)manager).activeServers$packs()) {
            PackEntryAccess pack = (PackEntryAccess)entry;
            if (!pack.activeServers$accepted() || pack.activeServers$discarded() || pack.activeServers$path() != null) continue;
            return false;
        }
        return true;
    }

    public static ServerResourcePackLoader fresh() {
        if (network == null) {
            throw new IllegalStateException("Resource pack loader is not initialized");
        }
        MinecraftClient client = MinecraftClient.getInstance();
        return new ServerResourcePackLoader(client, cacheRoot.resolve(UUID.randomUUID().toString()), new RunArgs.Network(client.getSession(), ResourcePacks.network.netProxy));
    }

    public static void park(ServerResourcePackLoader loader, ServerResourcePackLoader empty, boolean reload) {
        RELOADS.park(loader);
        ((ClientAccess)MinecraftClient.getInstance()).activeServers$packLoader(empty);
        if (reload && ResourcePacks.hasPacks(loader)) {
            MinecraftClient.getInstance().reloadResources();
        }
    }

    public static void resume(ServerResourcePackLoader loader) {
        ServerResourcePackLoader previous = ResourcePacks.visible();
        boolean changed = ResourcePacks.hasPacks(previous) || ResourcePacks.hasPacks(loader);
        ((ClientAccess)MinecraftClient.getInstance()).activeServers$packLoader(loader);
        ReloadScheduler.ReloadContext pending = RELOADS.resume(loader);
        if (pending != null) {
            ((PackLoaderAccess)loader).activeServers$reload(pending);
        } else if (changed) {
            MinecraftClient.getInstance().reloadResources();
        }
        if (previous != loader && !RELOADS.parked(previous)) {
            ResourcePacks.release(previous);
        }
    }

    private static boolean hasPacks(ServerResourcePackLoader loader) {
        boolean[] found = new boolean[]{false};
        ((PackLoaderAccess)loader).activeServers$provider().register(p -> {
            found[0] = true;
        });
        return found[0];
    }

    public static boolean defer(ServerResourcePackLoader loader, ReloadScheduler.ReloadContext context) {
        if (CLOSED.contains(loader)) {
            context.onFailure(true);
            return true;
        }
        return RELOADS.defer(loader, context);
    }

    public static boolean pending(ServerResourcePackLoader loader) {
        return RELOADS.pending(loader);
    }

    public static void release(ServerResourcePackLoader loader) {
        if (loader == ResourcePacks.visible() || !CLOSED.add(loader)) {
            return;
        }
        loader.clear();
        ReloadScheduler.ReloadContext pending = RELOADS.resume(loader);
        if (pending != null) {
            pending.onFailure(true);
        }
        try {
            loader.close();
        }
        catch (Exception ex) {
            ActiveServers.LOGGER.warn("Could not close a parked pack downloader", (Throwable)ex);
        }
    }

    static {
        RELOADS = new DeferredReloads();
        CLOSED = Collections.newSetFromMap(new WeakHashMap());
    }
}

