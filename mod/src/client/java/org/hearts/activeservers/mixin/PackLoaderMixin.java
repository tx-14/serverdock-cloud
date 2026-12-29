
package org.hearts.activeservers.mixin;

import java.nio.file.Path;
import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.client.MinecraftClient;
import net.minecraft.resource.ResourcePackProvider;
import net.minecraft.client.RunArgs;
import net.minecraft.client.resource.server.ReloadScheduler;
import org.hearts.activeservers.ResourcePacks;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(value={ServerResourcePackLoader.class})
public abstract class PackLoaderMixin {
    @Inject(method={"<init>"}, at={@At(value="RETURN")})
    private void serverdock$rememberFactory(MinecraftClient client, Path directory, RunArgs.Network network, CallbackInfo ci) {
        ResourcePacks.configure(directory, network);
    }

    @Inject(method={"getPassthroughPackProvider"}, at={@At(value="HEAD")}, cancellable=true)
    private void serverdock$visibleProvider(CallbackInfoReturnable<ResourcePackProvider> cir) {
        cir.setReturnValue(ResourcePacks::registerVisible);
    }

    @Inject(method={"reload"}, at={@At(value="HEAD")}, cancellable=true)
    private void serverdock$deferBackground(ReloadScheduler.ReloadContext context, CallbackInfo ci) {
        if (ResourcePacks.defer((ServerResourcePackLoader)(Object)this, context)) {
            ci.cancel();
        }
    }
}

