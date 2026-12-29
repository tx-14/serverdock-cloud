
package org.hearts.activeservers.mixin;

import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.resource.ResourcePackProvider;
import net.minecraft.client.resource.server.ReloadScheduler;
import net.minecraft.client.resource.server.ServerResourcePackManager;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(value={ServerResourcePackLoader.class})
public interface PackLoaderAccess {
    @Accessor(value="manager")
    public ServerResourcePackManager activeServers$manager();

    @Accessor(value="packProvider")
    public ResourcePackProvider activeServers$provider();

    @Accessor(value="reloadContext")
    public ReloadScheduler.ReloadContext activeServers$reloadContext();

    @Invoker(value="reload")
    public void activeServers$reload(ReloadScheduler.ReloadContext var1);
}

