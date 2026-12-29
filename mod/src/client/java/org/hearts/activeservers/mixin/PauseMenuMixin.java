package org.hearts.activeservers.mixin;

import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.screen.GameMenuScreen;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.text.Text;
import org.hearts.activeservers.ActiveServersScreen;
import org.hearts.activeservers.CloudSync;
import org.hearts.activeservers.HandoffManager;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(GameMenuScreen.class)
public abstract class PauseMenuMixin extends Screen {
    @Shadow
    private ButtonWidget disconnectButton;

    @Shadow
    private ButtonWidget backButton;

    protected PauseMenuMixin(Text title) {
        super(title);
    }

    @Inject(method = "init", at = @At("RETURN"))
    private void addCloudServerButton(CallbackInfo ci) {
        if (this.disconnectButton == null || MinecraftClient.getInstance().isInSingleplayer()) {
            return;
        }

        // Add "Mod Cloud Server" button directly below Disconnect
        int x = this.disconnectButton.getX();
        int y = this.disconnectButton.getY() + this.disconnectButton.getHeight() + 4;
        int width = this.disconnectButton.getWidth();
        int height = this.disconnectButton.getHeight();

        ButtonWidget cloudButton = ButtonWidget.builder(
                Text.literal("Mod Cloud Server"),
                button -> onCloudButtonClick()
        ).dimensions(x, y, width, height).build();

        // Insert after disconnect button in the widget list
        this.addDrawableChild(cloudButton);
        this.cloudButton = cloudButton;

        // Adjust buttons below (back button, etc.)
        repositionButtonsBelow(y + height + 4);
    }

    @Unique
    private ButtonWidget cloudButton;

    private void onCloudButtonClick() {
        var handoffState = HandoffManager.getState();
        if (handoffState == HandoffManager.State.IDLE || handoffState == HandoffManager.State.FAILED) {
            // Start handoff
            HandoffManager.startHandoff().thenAccept(success -> {
                if (!success) {
                    // Error already set in HandoffManager
                }
            });
        } else if (handoffState == HandoffManager.State.COMPLETING) {
            // Already completing - do nothing
        } else {
            // Cancel handoff
            HandoffManager.cancelHandoff("Cancelled by user");
        }
    }

    private void repositionButtonsBelow(int startY) {
        // Move back button and any other buttons down
        if (this.backButton != null) {
            this.backButton.setY(startY);
        }
    }

    @Inject(method = "render", at = @At("HEAD"))
    private void renderHandoffStatus(net.minecraft.client.gui.DrawContext context, int mouseX, int mouseY, float delta, CallbackInfo ci) {
        if (!CloudSync.enabled()) return;

        var state = HandoffManager.getState();
        if (state == HandoffManager.State.IDLE) return;

        int y = this.cloudButton != null ? this.cloudButton.getY() + this.cloudButton.getHeight() + 8 : this.height / 2 + 20;

        String statusText = switch (state) {
            case PREPARING -> "Preparing handoff...";
            case WAITING_WORKER -> "Waiting for cloud connection...";
            case WORKER_CONNECTED -> "Cloud connected, verifying...";
            case VERIFYING -> "Verifying player online...";
            case COMPLETING -> "Finalizing...";
            case FAILED -> "Failed: " + HandoffManager.getLastError();
            default -> "";
        };

        int color = switch (state) {
            case COMPLETING -> 0x55FF55;
            case FAILED -> 0xFF5555;
            case WAITING_WORKER, WORKER_CONNECTED, VERIFYING -> 0xFFAA00;
            default -> 0xAAAAAA;
        };

        context.drawCenteredTextWithShadow(this.textRenderer, Text.literal(statusText), this.width / 2, y, color);
    }
}