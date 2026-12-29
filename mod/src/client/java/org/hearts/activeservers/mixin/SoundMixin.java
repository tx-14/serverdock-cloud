
package org.hearts.activeservers.mixin;

import net.minecraft.client.sound.SoundSystem;
import net.minecraft.client.sound.SoundManager;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(value={SoundManager.class})
public abstract class SoundMixin {
    @Inject(method={"play"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$silent(CallbackInfoReturnable<SoundSystem.PlayResult> ci) {
        if (Sessions.background()) {
            ci.setReturnValue((Object)SoundSystem.PlayResult.field_60956);
        }
    }

    @Inject(method={"play", "playNextTick", "stop", "stopSounds", "stopAll"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$skip(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

