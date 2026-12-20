package com.raxim.myscoutee.microservices.transport.administration;

public final class OperationalTelemetryProtocol extends TelemetryCommands {
    private OperationalTelemetryProtocol() {}
    public static String[] paths() { return new String[]{PATH}; }
}
