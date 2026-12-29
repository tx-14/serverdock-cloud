
package org.hearts.activeservers.mixin;

import net.minecraft.client.particle.ParticleManager;
import net.minecraft.client.particle.Particle;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(value={ParticleManager.class})
public abstract class ParticleMixin {
    @Inject(method={"addParticle"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$ignore(CallbackInfoReturnable<Particle> ci) {
        if (Sessions.background()) {
            ci.setReturnValue(null);
        }
    }

    @Inject(method={"addEmitter", "addEmitter", "addParticle"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$skip(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

