package dev.terminalv4.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public final class ServerAddressTest {
    @Test public void normalizesTlsOrigins() {
        assertEquals("https://my-machine.example.ts.net", ServerAddress.origin(" HTTPS://My-Machine.example.ts.net:443/ "));
        assertEquals("https://192.168.1.4:3030", ServerAddress.origin("https://192.168.1.4:3030"));
        assertEquals("https://[2001:db8::1]:8443", ServerAddress.origin("https://[2001:db8::1]:8443/"));
        assertEquals("https://workspace", ServerAddress.origin("https://workspace"));
    }

    @Test public void rejectsCredentialsAndNonOrigins() {
        assertNull(ServerAddress.origin(null));
        for (String value : new String[] {
            "", "example.com", "http://host", "javascript:alert(1)", "intent://host",
            "https://", "https:///host", "https://host/app", "https://host//",
            "https://host?token=value", "https://host/#secret", "https://user:pw@host",
            "https://host:", "https://host:0", "https://host:65536", "https://host:0080",
            "https://host\\@evil.com", "https://host%2Fpath", "https://example.com\nevil.com",
            "https://127.1", "https://0177.0.0.1", "https://0x7f000001", "https://[fe80::1%25eth0]"
        }) assertNull(value, ServerAddress.origin(value));
    }
}
