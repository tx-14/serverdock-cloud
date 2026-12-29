package org.hearts.activeservers;

import net.minecraft.client.input.KeyInput;
import net.minecraft.text.Text;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.screen.Screen;

public final class ActiveServersScreen extends Screen {
    private final Screen parentScreen;
    private ButtonWidget backButton;
    private ButtonWidget disconnectButton;

    public ActiveServersScreen(Screen parent) {
        super(Text.literal("ServerDock Cloud"));
        this.parentScreen = parent;
    }

    @Override
    protected void init() {
        int w = 200, h = 24;
        int x = (this.width - w) / 2;
        int y = (this.height - h) / 2 + 60;

        this.backButton = (ButtonWidget) this.addDrawableChild(ButtonWidget.builder(
                Text.literal("Back"), b -> this.close())
                .dimensions(x, y, w, h).build());

        this.disconnectButton = (ButtonWidget) this.addDrawableChild(ButtonWidget.builder(
                Text.literal("Disconnect Cloud"), b -> onDisconnectClick())
                .dimensions(x, y - h - 8, w, h).build());

        updateButtonsForState();
    }

    private void onDisconnectClick() {
        HandoffManager.cancelHandoff("Disconnected from cloud via menu");
        if (HandoffManager.getState() == HandoffManager.State.COMPLETING) {
            // Already in cloud session - request worker disconnect
            // The worker will handle this via backend
        }
    }

    private void updateButtonsForState() {
        if (this.disconnectButton == null) return;
        var state = HandoffManager.getState();
        boolean inCloud = (state == HandoffManager.State.COMPLETING);
        this.disconnectButton.active = inCloud || HandoffManager.isHandoffInProgress();
        this.disconnectButton.setMessage(Text.literal(inCloud ? "Disconnect Cloud" : "Cancel Handoff"));
    }

    @Override
    public void tick() {
        updateButtonsForState();
    }

    @Override
    public void render(DrawContext context, int mouseX, int mouseY, float delta) {
        super.render(context, mouseX, mouseY, delta);

        context.drawCenteredTextWithShadow(this.textRenderer, this.title, this.width / 2, this.height / 2 - 100, -1);

        var state = HandoffManager.getState();
        String statusText = switch (state) {
            case IDLE -> "Not connected to cloud";
            case PREPARING -> "Preparing handoff...";
            case WAITING_WORKER -> "Waiting for cloud worker...";
            case WORKER_CONNECTED -> "Worker connected, verifying player...";
            case VERIFYING -> "Verifying player online...";
            case COMPLETING -> "Cloud session active";
            case FAILED -> "Handoff failed";
        };
        int color = switch (state) {
            case COMPLETING -> 0x55FF55;
            case FAILED -> 0xFF5555;
            case WAITING_WORKER, WORKER_CONNECTED, VERIFYING -> 0xFFAA00;
            case PREPARING -> 0xFFAA00;
            default -> 0xAAAAAA;
        };
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Status: " + statusText), this.width / 2, this.height / 2 - 60, color);

        String error = HandoffManager.getLastError();
        if (!error.isBlank()) {
            context.drawCenteredTextWithShadow(this.textRenderer,
                    Text.literal(error), this.width / 2, this.height / 2 - 20, 0xFF5555);
        }

        if (state == HandoffManager.State.COMPLETING) {
            String id = HandoffManager.getSessionId();
            if (!id.isBlank()) {
                context.drawCenteredTextWithShadow(this.textRenderer,
                        Text.literal("Session: " + id.substring(0, Math.min(8, id.length())) + "..."),
                        this.width / 2, this.height / 2 + 20, 0x888888);
            }
        }
    }

    @Override
    public boolean keyPressed(KeyInput input) {
        if (input.key() == 294) { // F10
            this.close();
            return true;
        }
        return super.keyPressed(input);
    }

    @Override
    public void close() {
        this.client.setScreen(this.parentScreen);
    }
}