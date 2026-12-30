package org.hearts.activeservers.mixin;

import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.screen.GameMenuScreen;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.text.Text;
import org.hearts.activeservers.HandoffManager;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GameMenuScreen.class)
public abstract class PauseMenuMixin extends Screen {
    // In Yarn 1.21.11 the vanilla disconnect/save-and-quit button field is
    // named exitButton (there are no disconnectButton/backButton fields).
    @Shadow
    private ButtonWidget exitButton;

    @Unique
    private ButtonWidget activeServers$cloudButton;

    protected PauseMenuMixin(Text title) {
        super(title);
    }

    @Inject(method = "initWidgets", at = @At("RETURN"))
    private void activeServers$addCloudButton(CallbackInfo ci) {
        this.activeServers$cloudButton = null;
        if (this.exitButton == null || MinecraftClient.getInstance().isInSingleplayer()) {
            return;
        }
        int x = this.exitButton.getX();
        int y = this.exitButton.getY() + this.exitButton.getHeight() + 4;
        int width = this.exitButton.getWidth();
        int height = this.exitButton.getHeight();
        this.activeServers$cloudButton = (ButtonWidget) this.addDrawableChild(
                ButtonWidget.builder(Text.literal("Mod Cloud Server"), b -> this.activeServers$onCloudClick())
                        .dimensions(x, y, width, height)
                        .build());
    }

    @Unique
    private void activeServers$onCloudClick() {
        HandoffManager.State state = HandoffManager.getState();
        if (state == HandoffManager.State.IDLE || state == HandoffManager.State.FAILED) {
            HandoffManager.startHandoff();
        } else if (state != HandoffManager.State.COMPLETING) {
            HandoffManager.cancelHandoff("Cancelled by user");
        }
    }

    @Inject(method = "render", at = @At("HEAD"))
    private void activeServers$renderStatus(DrawContext context, int mouseX, int mouseY, float delta, CallbackInfo ci) {
        if (this.activeServers$cloudButton == null) return;
        HandoffManager.State state = HandoffManager.getState();
        // Always surface failures (e.g. "Cloud not configured") even when the
        // cloud is disabled, so a click never appears to do nothing.
        if (state == HandoffManager.State.IDLE) return;
        int y = this.activeServers$cloudButton.getY() + this.activeServers$cloudButton.getHeight() + 8;
        String statusText = switch (state) {
            case PREPARING -> "Preparing handoff...";
            case WAITING_WORKER -> "Waiting for cloud connection...";
            case WORKER_CONNECTED -> "Cloud connected, verifying position...";
            case VERIFYING -> "Verifying player position...";
            case COMPLETING -> "Finalizing...";
            case FAILED -> "Failed: " + HandoffManager.getLastError();
            default -> "";
        };
        if (state == HandoffManager.State.WAITING_WORKER && !HandoffManager.getAuthUserCode().isBlank()) {
            // Microsoft device-code vs server web-verification (e.g. Pika):
            // both arrive through the same relay, but only Microsoft wants a code typed in.
            if (HandoffManager.getAuthVerificationUri().contains("microsoft.com")) {
                statusText = "Enter code " + HandoffManager.getAuthUserCode() + " at microsoft.com/link";
            } else {
                statusText = "Server verification opened in browser - complete it there";
            }
        }
        int color = switch (state) {
            case COMPLETING -> 0x55FF55;
            case FAILED -> 0xFF5555;
            case WAITING_WORKER, WORKER_CONNECTED, VERIFYING, PREPARING -> 0xFFAA00;
            default -> 0xAAAAAA;
        };
        context.drawCenteredTextWithShadow(this.textRenderer, Text.literal(statusText), this.width / 2, y, color);
    }
}
