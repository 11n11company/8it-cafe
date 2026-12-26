package com.eightitcafe.printagent.gateway

enum class GatewayOperationalStatus(val label: String) {
    SETUP_REQUIRED("Setup required"),
    LOCAL_GATEWAY_UNAVAILABLE("Local gateway unavailable"),
    PRINTER_UNAVAILABLE("Printer unavailable"),
    SYNCHRONIZING("Synchronizing"),
    OFFLINE_BILLING_AVAILABLE("Offline — billing available"),
    ONLINE("Online")
}

data class GatewayStatusSnapshot(
    val isProvisioned: Boolean,
    val isGatewayRunning: Boolean,
    val isWifiConnected: Boolean,
    val isInternetAndRailwayReachable: Boolean,
    val isPrinterAvailable: Boolean,
    val isSyncing: Boolean
)

object GatewayStatusCalculator {
    fun resolveStatus(s: GatewayStatusSnapshot): GatewayOperationalStatus {
        if (!s.isProvisioned) return GatewayOperationalStatus.SETUP_REQUIRED
        if (!s.isGatewayRunning) return GatewayOperationalStatus.LOCAL_GATEWAY_UNAVAILABLE
        if (!s.isPrinterAvailable) return GatewayOperationalStatus.PRINTER_UNAVAILABLE
        if (s.isSyncing && s.isInternetAndRailwayReachable) return GatewayOperationalStatus.SYNCHRONIZING
        // Never report Online merely because Wi-Fi is connected; require Internet/Railway reachability.
        if (!s.isInternetAndRailwayReachable) return GatewayOperationalStatus.OFFLINE_BILLING_AVAILABLE
        return GatewayOperationalStatus.ONLINE
    }
}
