package dev.terminalv4.mobile;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

final class ServerAddress {
    private ServerAddress() {}

    static String origin(String input) {
        if (input == null) return null;
        try {
            URI uri = new URI(input.trim()).parseServerAuthority();
            String host = uri.getHost();
            int port = uri.getPort();
            if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null
                    || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                    || uri.getRawFragment() != null || host.contains("%") || host.endsWith(".")
                    || (!uri.getRawPath().isEmpty() && !"/".equals(uri.getRawPath()))
                    || port == 0 || port > 65535) return null;

            // Only pass authorities that the browser and Java can interpret the same way.
            String suffix = port == -1 ? "" : ":" + port;
            if (!(host + suffix).equals(uri.getRawAuthority())) return null;
            String lastLabel = host.substring(host.lastIndexOf('.') + 1);
            if (lastLabel.matches("(?i)0x[0-9a-f]*|[0-9]+")) {
                String[] octets = host.split("\\.");
                if (octets.length != 4) return null;
                for (String part : octets) {
                    if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return null;
                }
            }
            return "https://" + host.toLowerCase(Locale.ROOT) + (port == 443 ? "" : suffix);
        } catch (URISyntaxException invalid) {
            return null;
        }
    }
}
