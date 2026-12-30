package org.hearts.activeservers;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.OpenOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileAttribute;
import java.util.Properties;

public final class DockConfig {
    public static final int DEFAULT_LIMIT = 3;
    public static final int HIGHEST_LIMIT = 64;
    private final Path path;
    private int limit = 3;
    private boolean cloudEnabled = false;
    private String backendUrl = "";
    private String cloudToken = "";
    private String cloudClientId = "";
    private String workerHealthUrl = "https://serverdock-cloud-worker.onrender.com/health";

    public DockConfig(Path path) {
        this.path = path;
    }

    public int limit() {
        return this.limit;
    }

    public boolean cloudEnabled() {
        return this.cloudEnabled;
    }

    public String backendUrl() {
        return this.backendUrl;
    }

    /** Local-only API token for the cloud backend. Stored in serverdock.properties; never log it. */
    public String cloudToken() {
        return this.cloudToken;
    }

    public String cloudClientId() {
        return this.cloudClientId;
    }

    public String workerHealthUrl() {
        return this.workerHealthUrl;
    }

    public void assignClientId(String clientId) throws IOException {
        this.cloudClientId = clientId;
        this.saveAll(this.limit, this.cloudEnabled, this.backendUrl, this.cloudToken, this.cloudClientId);
    }

    public static int parseLimit(String value) {
        int result = Integer.parseInt(value.trim());
        if (result < 1 || result > 64) {
            throw new IllegalArgumentException("Use a number from 1 to 64");
        }
        return result;
    }

    public void load() throws IOException {
        if (!Files.exists(this.path, new LinkOption[0])) {
            return;
        }
        Properties properties = new Properties();
        try (BufferedReader reader = Files.newBufferedReader(this.path, StandardCharsets.UTF_8);) {
            properties.load(reader);
        }
        this.limit = DockConfig.parseLimit(properties.getProperty("maxBackgroundServers", Integer.toString(3)));
        this.cloudEnabled = Boolean.parseBoolean(properties.getProperty("cloudEnabled", "false"));
        this.backendUrl = properties.getProperty("backendUrl", "").trim();
        this.cloudToken = properties.getProperty("cloudToken", "").trim();
        this.cloudClientId = properties.getProperty("cloudClientId", "").trim();
        String whu = properties.getProperty("workerHealthUrl", "").trim();
        if (!whu.isBlank()) this.workerHealthUrl = whu;
    }

    public void save(int value) throws IOException {
        this.saveAll(value, this.cloudEnabled, this.backendUrl, this.cloudToken, this.cloudClientId);
    }

    public void saveAll(int value, boolean cloudEnabled, String backendUrl, String cloudToken, String cloudClientId) throws IOException {
        int checked = DockConfig.parseLimit(Integer.toString(value));
        String url = backendUrl == null ? "" : backendUrl.trim();
        String token = cloudToken == null ? "" : cloudToken.trim();
        String clientId = cloudClientId == null ? "" : cloudClientId.trim();
        Path parent = this.path.toAbsolutePath().getParent();
        Files.createDirectories(parent, new FileAttribute[0]);
        Path temporary = Files.createTempFile(parent, "serverdock-", ".tmp", new FileAttribute[0]);
        try {
            Properties properties = new Properties();
            properties.setProperty("maxBackgroundServers", Integer.toString(checked));
            properties.setProperty("cloudEnabled", Boolean.toString(cloudEnabled));
            properties.setProperty("backendUrl", url);
            properties.setProperty("cloudToken", token);
            properties.setProperty("cloudClientId", clientId);
            properties.setProperty("workerHealthUrl", this.workerHealthUrl);
            StringWriter buffer = new StringWriter();
            properties.store(buffer, "ServerDock settings. cloudToken is a local secret - do not share this file.");
            Files.writeString((Path)temporary, buffer.toString(), StandardCharsets.UTF_8, (OpenOption[])new OpenOption[0]);
            try {
                Files.move(temporary, this.path, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException ex) {
                Files.move(temporary, this.path, StandardCopyOption.REPLACE_EXISTING);
            }
            this.limit = checked;
            this.cloudEnabled = cloudEnabled;
            this.backendUrl = url;
            this.cloudToken = token;
            this.cloudClientId = clientId;
        } finally {
            Files.deleteIfExists(temporary);
        }
    }
}
