
package org.hearts.activeservers.mixin;

import net.minecraft.client.render.WorldRenderer;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={WorldRenderer.class})
public abstract class WorldRendererMixin {
    @Inject(method={"updateBlock", "scheduleBlockRenders", "scheduleBlockRerenderIfNeeded", "scheduleChunkRenders3x3x3", "scheduleChunkRenders", "scheduleChunkRender", "scheduleChunkRender", "onChunkUnload", "setBlockBreakingInfo", "scheduleNeighborUpdates", "scheduleTerrainUpdate"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$skipBackground(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

